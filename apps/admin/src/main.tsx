import { useCustom } from "@refinedev/core";
import {
  Alert,
  Button,
  Descriptions,
  Flex,
  Input,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tabs,
  Typography,
} from "antd";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { currency, dateTime, Panel, request, type Language } from "./panel";
import { Policies } from "./policies";
import { FeedbackAnalytics } from "./feedback";
import { OperationalAnalytics } from "./operational-analytics";
import { Simulations } from "./simulations";
import "./styles.css";

type Case = {
  id: string;
  priority: number;
  state: "OPEN" | "CLAIMED" | "RESOLVED" | "CANCELLED";
  slaAt: string;
  overdue: boolean;
  owned: boolean;
  leaseUntil: string | null;
  fence?: number;
};
type Detail = Case & {
  orderId: string | null;
  orderVersion: number;
  totalMinor: number | null;
  payments: { method: string; amountMinor: number }[];
  evidence: {
    score: number;
    signals?: unknown;
    reasons?: unknown;
    policyVersion?: string;
  };
  result?: { decision: string | null; decision_version: number };
  history: {
    action: string;
    occurred_at: string;
    justification: string | null;
  }[];
};
type Action =
  | { action: "claim" }
  | { action: "renew" | "release"; fence: number }
  | {
      action: "resolve";
      fence: number;
      decision: "APPROVE" | "DECLINE";
      justification: string;
    };

const title = { pt: "Fraud Engine", en: "Fraud Engine" };
const endpoint = "/v1/admin/review-cases";
const labels = {
  ACTIVE: ["Em fila", "In queue"],
  OPEN: ["Disponível", "Available"],
  CLAIMED: ["Em revisão", "Claimed"],
  RESOLVED: ["Concluído", "Resolved"],
  CANCELLED: ["Cancelado", "Cancelled"],
  ALL: ["Todos", "All"],
} as const;

function Desk({ lang }: { lang: Language }) {
  const pt = lang === "pt";
  const [selected, setSelected] = useState<string>();
  const [filter, setFilter] = useState<keyof typeof labels>("ACTIVE");
  const [page, setPage] = useState(1);
  const { result, query } = useCustom<{ data: Case[]; hasNext: boolean }>({
    url: `${endpoint}?state=${filter}&page=${page}`,
    method: "get",
    queryOptions: { retry: false, refetchInterval: 15_000 },
  });

  return (
    <div className="desk">
      <section
        className="panel"
        aria-label={pt ? "Fila padrão" : "Default queue"}
      >
        <Flex
          className="controls"
          justify="space-between"
          align="center"
          wrap
          gap={10}
        >
          <Typography.Text strong>
            {pt ? "Fila padrão" : "Default queue"}
          </Typography.Text>
          <Select
            aria-label={pt ? "Estado do caso" : "Case status"}
            value={filter}
            options={Object.entries(labels).map(
              ([value, [local, english]]) => ({
                value,
                label: pt ? local : english,
              }),
            )}
            onChange={(value) => {
              setFilter(value as keyof typeof labels);
              setPage(1);
            }}
          />
        </Flex>
        {query.isError && (
          <Alert
            showIcon
            type="error"
            message={
              pt
                ? "Não foi possível carregar a fila."
                : "The queue could not be loaded."
            }
          />
        )}
        <Table<Case>
          rowKey="id"
          loading={query.isPending}
          scroll={{ x: 440 }}
          pagination={false}
          dataSource={result.data?.data}
          locale={{ emptyText: pt ? "Nenhum caso" : "No cases" }}
          columns={[
            {
              title: pt ? "Avaliação" : "Assessment",
              dataIndex: "id",
              render: (id: string) => (
                <Button
                  type="link"
                  aria-pressed={id === selected}
                  title={id}
                  onClick={() => setSelected(id)}
                >
                  {id.slice(0, 8)}
                </Button>
              ),
            },
            { title: pt ? "Risco" : "Risk score", dataIndex: "priority" },
            {
              title: pt ? "Estado" : "Status",
              dataIndex: "state",
              render: (state: Case["state"]) => labels[state][pt ? 0 : 1],
            },
            {
              title: pt ? "Prazo" : "Due",
              dataIndex: "slaAt",
              render: (due: string, row: Case) => (
                <Tag color={row.overdue ? "error" : "default"}>
                  {dateTime(due, lang)}
                </Tag>
              ),
            },
          ]}
        />
        <Space className="page-controls">
          <Button disabled={page <= 1} onClick={() => setPage(page - 1)}>
            {pt ? "Anterior" : "Previous"}
          </Button>
          <Button
            disabled={page >= 100 || !result.data?.hasNext}
            onClick={() => setPage(page + 1)}
          >
            {pt ? "Próxima" : "Next"}
          </Button>
        </Space>
      </section>
      {selected && (
        <Review
          key={selected}
          id={selected}
          lang={lang}
          onChange={() => void query.refetch()}
        />
      )}
    </div>
  );
}

function Review({
  id,
  lang,
  onChange,
}: {
  id: string;
  lang: Language;
  onChange: () => void;
}) {
  const pt = lang === "pt";
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<number>();
  const [justification, setJustification] = useState("");
  const { result, query } = useCustom<Detail>({
    url: `${endpoint}/${id}`,
    method: "get",
    queryOptions: { retry: false, refetchInterval: 15_000 },
  });

  async function change(command: Action) {
    setBusy(true);
    setFailure(undefined);
    try {
      await request(`${endpoint}/${id}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(command),
      });
      if (command.action === "resolve") setJustification("");
    } catch (error) {
      setFailure((error as { statusCode?: number }).statusCode ?? 500);
    } finally {
      await query.refetch();
      onChange();
      setBusy(false);
    }
  }

  const detail = result.data;
  if (query.isPending)
    return (
      <section className="panel">
        <Spin aria-label={pt ? "Carregando caso" : "Loading case"} />
      </section>
    );
  if (query.isError || !detail)
    return (
      <Alert
        showIcon
        type="error"
        message={pt ? "Caso indisponível." : "Case unavailable."}
      />
    );
  const fence = detail.fence;
  return (
    <section
      className="panel"
      aria-label={pt ? "Detalhes do caso" : "Case details"}
    >
      <Typography.Title level={2}>
        {pt ? "Avaliação" : "Assessment"} {id.slice(0, 8)}
      </Typography.Title>
      <Descriptions
        size="small"
        column={1}
        items={[
          {
            key: "order",
            label: pt ? "Pedido" : "Order",
            children: detail.orderId
              ? `${detail.orderId} · v${detail.orderVersion}`
              : "—",
          },
          {
            key: "total",
            label: "Total",
            children:
              detail.totalMinor == null
                ? "—"
                : currency(detail.totalMinor, lang),
          },
          {
            key: "payments",
            label: pt ? "Pagamentos" : "Payments",
            children:
              detail.payments
                .map(
                  (payment) =>
                    `${payment.method} · ${currency(payment.amountMinor, lang)}`,
                )
                .join(", ") || "—",
          },
          {
            key: "score",
            label: pt ? "Risco" : "Risk score",
            children: detail.evidence.score,
          },
          {
            key: "policy",
            label: pt ? "Política" : "Policy",
            children: detail.evidence.policyVersion ?? "—",
          },
          {
            key: "signals",
            label: pt ? "Sinais" : "Signals",
            children: (
              <span className="evidence">
                {JSON.stringify(detail.evidence.signals, null, 2) ?? "—"}
              </span>
            ),
          },
          {
            key: "reasons",
            label: pt ? "Motivos" : "Reasons",
            children: JSON.stringify(detail.evidence.reasons) ?? "—",
          },
          {
            key: "decision",
            label: pt ? "Decisão" : "Decision",
            children: detail.result?.decision
              ? `${detail.result.decision} · v${detail.result.decision_version}`
              : "—",
          },
          {
            key: "lease",
            label: pt ? "Reserva válida até" : "Claim expires at",
            children: detail.leaseUntil
              ? dateTime(detail.leaseUntil, lang)
              : "—",
          },
        ]}
      />
      {failure && (
        <Alert
          className="controls"
          showIcon
          type="error"
          message={
            failure === 409
              ? pt
                ? "A posse deste caso mudou. Atualize a seleção."
                : "This claim changed. Select the case again."
              : pt
                ? "Não foi possível registrar a ação."
                : "The action could not be recorded."
          }
        />
      )}
      {detail.state === "OPEN" && (
        <Button
          type="primary"
          loading={busy}
          onClick={() => void change({ action: "claim" })}
        >
          {pt ? "Assumir caso" : "Claim case"}
        </Button>
      )}
      {detail.owned && fence !== undefined && (
        <Flex vertical gap={10}>
          <Space wrap>
            <Button
              disabled={busy}
              onClick={() => void change({ action: "renew", fence })}
            >
              {pt ? "Renovar posse" : "Renew claim"}
            </Button>
            <Button
              disabled={busy}
              onClick={() => void change({ action: "release", fence })}
            >
              {pt ? "Liberar caso" : "Release case"}
            </Button>
          </Space>
          <Input.TextArea
            maxLength={500}
            showCount
            rows={3}
            value={justification}
            disabled={busy}
            aria-label={pt ? "Justificativa" : "Justification"}
            placeholder={
              pt ? "Justificativa da decisão" : "Decision justification"
            }
            onChange={(event) => setJustification(event.target.value)}
          />
          <Space wrap>
            {(["APPROVE", "DECLINE"] as const).map((decision) => (
              <Button
                key={decision}
                type="primary"
                danger={decision === "DECLINE"}
                disabled={busy || !justification.trim()}
                onClick={() =>
                  void change({
                    action: "resolve",
                    fence,
                    decision,
                    justification,
                  })
                }
              >
                {decision === "APPROVE"
                  ? pt
                    ? "Aprovar"
                    : "Approve"
                  : pt
                    ? "Recusar"
                    : "Decline"}
              </Button>
            ))}
          </Space>
        </Flex>
      )}
      <Typography.Title level={3}>
        {pt ? "Histórico" : "History"}
      </Typography.Title>
      <ul className="evidence">
        {detail.history.map((entry, index) => (
          <li key={index}>
            {dateTime(entry.occurred_at, lang)} · {entry.action}
            {entry.justification ? ` · ${entry.justification}` : ""}
          </li>
        ))}
      </ul>
    </section>
  );
}

const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <Panel title={title}>
      {(lang, roles) => {
        const views = [];
        if (roles.includes("risk-analyst")) {
          views.push({
            key: "review",
            label: lang === "pt" ? "Mesa de revisão" : "Review desk",
            children: <Desk lang={lang} />,
          });
          views.push({
            key: "operations",
            label: lang === "pt" ? "Operação" : "Operations",
            children: <OperationalAnalytics lang={lang} />,
          });
          views.push({
            key: "feedback",
            label: "Feedback",
            children: <FeedbackAnalytics lang={lang} />,
          });
        }
        if (roles.some((role) => role.startsWith("policy-"))) {
          views.push({
            key: "policies",
            label:
              lang === "pt" ? "Governança de políticas" : "Policy governance",
            children: (
              <Policies lang={lang} author={roles.includes("policy-author")} />
            ),
          });
          views.push({
            key: "simulations",
            label: lang === "pt" ? "Simulação A/B" : "A/B simulation",
            children: <Simulations lang={lang} />,
          });
        }
        return views.length === 1 ? (
          views[0]?.children
        ) : (
          <Tabs items={views} destroyOnHidden />
        );
      }}
    </Panel>,
  );
