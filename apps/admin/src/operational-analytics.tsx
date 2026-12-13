import { useCustom } from "@refinedev/core";
import { Alert, Descriptions, Select, Spin, Table, Typography } from "antd";
import { useState } from "react";
import { dateTime, type Language } from "./panel";

type Decisions = {
  accepted: number;
  approved: number;
  declined: number;
  enteredReview: number;
  awaitingReview: number;
  awaitingDecision: number;
  errors: number;
  cancelled: number;
  decisionSamples: number;
  firstDecisionP95Ms: number | null;
};
type Breakdown = Decisions & { label: string | null };
type Report = {
  asOf: string;
  from: string;
  overview: Decisions;
  byMethod: Breakdown[];
  byPolicy: Breakdown[];
  omittedPolicies: number;
  providers: {
    provider: string;
    calls: number;
    failures: number;
    circuitOpen: number;
    p95Ms: number | null;
  }[];
  queues: {
    queue: string;
    backlog: number;
    overdue: number;
    resolved: number;
    slaSamples: number;
    withinSla: number;
  }[];
};

export function OperationalAnalytics({ lang }: { lang: Language }) {
  const pt = lang === "pt";
  const [days, setDays] = useState(7);
  const { result, query } = useCustom<Report>({
    url: `/v1/admin/analytics?days=${days}`,
    method: "get",
    queryOptions: { retry: false, refetchInterval: 30_000 },
  });
  const data = result.data;
  const locale = pt ? "pt-BR" : "en";
  const number = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const rate = (count: number, total: number) =>
    total ? `${percent.format(count / total)} (${count}/${total})` : "—";
  const latency = (value: number | null, samples: number) =>
    value === null
      ? "—"
      : `${number.format(value)} ms (n=${number.format(samples)})`;
  const metric = (label: string, children: string | number) => ({
    key: label,
    label,
    children: typeof children === "number" ? number.format(children) : children,
  });
  const approved = pt ? "Aprovação final" : "Final approval";
  const declined = pt ? "Recusa final" : "Final decline";
  const reviewed = pt ? "Enviadas à revisão" : "Sent to review";
  const accepted = pt ? "Avaliações aceitas" : "Accepted assessments";
  const emptyText = pt ? "Sem dados no período." : "No data for this period.";
  const methods: Record<string, string> = {
    CARD: pt ? "Cartão" : "Card",
    PIX: "Pix",
    MIXED: pt ? "Pix + cartão" : "Pix + card",
    UNKNOWN: pt ? "Sem snapshot disponível" : "Snapshot unavailable",
  };
  const providers: Record<string, string> = {
    device: pt ? "Dispositivo" : "Device",
    bureau: "Bureau",
    risk: pt ? "Risco" : "Risk",
  };

  function breakdown(title: string, rows: Breakdown[], byMethod: boolean) {
    return (
      <>
        <Typography.Title level={3}>{title}</Typography.Title>
        <Table
          aria-label={title}
          size="small"
          rowKey={(row) => row.label ?? ""}
          dataSource={rows}
          pagination={rows.length > 10 ? { pageSize: 10 } : false}
          locale={{ emptyText }}
          scroll={{ x: 520 }}
          columns={[
            {
              title: byMethod
                ? pt
                  ? "Método"
                  : "Method"
                : pt
                  ? "Política"
                  : "Policy",
              render: (_, row) =>
                row.label === null
                  ? methods.UNKNOWN
                  : byMethod
                    ? (methods[row.label] ?? row.label)
                    : row.label,
            },
            {
              title: accepted,
              render: (_, row) => number.format(row.accepted),
            },
            {
              title: approved,
              render: (_, row) => rate(row.approved, row.accepted),
            },
            {
              title: declined,
              render: (_, row) => rate(row.declined, row.accepted),
            },
            {
              title: reviewed,
              render: (_, row) => rate(row.enteredReview, row.accepted),
            },
          ]}
        />
      </>
    );
  }

  const overview = data?.overview;
  return (
    <section className="panel">
      <Typography.Title level={2}>
        {pt ? "Análise operacional" : "Operational analytics"}
      </Typography.Title>
      <Select
        className="controls"
        aria-label={pt ? "Janela operacional" : "Operations window"}
        value={days}
        onChange={setDays}
        options={[7, 30, 90].map((value) => ({
          value,
          label: `${value} ${pt ? "dias de histórico" : "days of history"}`,
        }))}
      />
      {query.isPending ? (
        <Spin />
      ) : query.isError ? (
        <Alert
          type="error"
          showIcon
          message={
            pt
              ? "A consulta operacional falhou."
              : "The operations report could not be loaded."
          }
        />
      ) : data && overview ? (
        <>
          <Typography.Paragraph>
            {dateTime(data.from, lang)} – {dateTime(data.asOf, lang)}
          </Typography.Paragraph>
          <Typography.Paragraph type="secondary">
            {pt
              ? "A janela usa a data de aceite. Avaliações enviadas à revisão também podem aparecer entre as aprovações ou recusas finais."
              : "The window uses acceptance time. Assessments sent to review can also count among final approvals or declines."}
          </Typography.Paragraph>
          <Descriptions
            bordered
            size="small"
            column={{ xs: 1, sm: 2, lg: 3 }}
            items={[
              metric(accepted, overview.accepted),
              metric(approved, rate(overview.approved, overview.accepted)),
              metric(declined, rate(overview.declined, overview.accepted)),
              metric(reviewed, rate(overview.enteredReview, overview.accepted)),
              metric(
                pt ? "Aguardando decisão" : "Awaiting decision",
                overview.awaitingDecision,
              ),
              metric(
                pt ? "Ainda em revisão" : "Still in review",
                overview.awaitingReview,
              ),
              metric(
                pt ? "Erros técnicos" : "Technical errors",
                overview.errors,
              ),
              metric(pt ? "Canceladas" : "Cancelled", overview.cancelled),
              metric(
                pt ? "Primeira decisão p95" : "First decision p95",
                latency(overview.firstDecisionP95Ms, overview.decisionSamples),
              ),
            ]}
          />
          {breakdown(
            pt ? "Por método de pagamento" : "By payment method",
            data.byMethod,
            true,
          )}
          {breakdown(
            pt ? "Por versão de política" : "By policy version",
            data.byPolicy,
            false,
          )}
          {data.omittedPolicies > 0 && (
            <Typography.Paragraph type="secondary">
              {pt
                ? `${data.omittedPolicies} versões fora da tabela por volume.`
                : `${data.omittedPolicies} lower-volume versions are outside this table.`}
            </Typography.Paragraph>
          )}
          <Typography.Title level={3}>
            {pt ? "Provedores" : "Providers"}
          </Typography.Title>
          <Table
            aria-label={pt ? "Provedores" : "Providers"}
            size="small"
            rowKey="provider"
            dataSource={data.providers}
            locale={{ emptyText }}
            pagination={false}
            scroll={{ x: 470 }}
            columns={[
              {
                title: pt ? "Provedor" : "Provider",
                render: (_, row) => providers[row.provider] ?? row.provider,
              },
              {
                title: pt ? "Chamadas" : "Calls",
                render: (_, row) => number.format(row.calls),
              },
              {
                title: pt ? "Taxa de falha" : "Failure rate",
                render: (_, row) => rate(row.failures, row.calls),
              },
              {
                title: pt ? "Bloqueios pelo circuito" : "Circuit skips",
                render: (_, row) => number.format(row.circuitOpen),
              },
              {
                title: pt ? "Latência p95" : "Latency p95",
                render: (_, row) => latency(row.p95Ms, row.calls),
              },
            ]}
          />
          <Typography.Title level={3}>
            {pt ? "Filas de revisão" : "Review queues"}
          </Typography.Title>
          <Table
            aria-label={pt ? "Filas de revisão" : "Review queues"}
            size="small"
            rowKey="queue"
            dataSource={data.queues}
            locale={{ emptyText }}
            pagination={false}
            scroll={{ x: 470 }}
            columns={[
              {
                title: pt ? "Fila" : "Queue",
                render: (_, row) =>
                  row.queue === "default"
                    ? pt
                      ? "Padrão"
                      : "Default"
                    : row.queue,
              },
              {
                title: pt ? "Em fila" : "In queue",
                render: (_, row) => number.format(row.backlog),
              },
              {
                title: pt ? "Vencidas" : "Overdue",
                render: (_, row) => number.format(row.overdue),
              },
              {
                title: pt ? "Resolvidas" : "Resolved",
                render: (_, row) => number.format(row.resolved),
              },
              {
                title: pt ? "Resolvidas no SLA" : "Resolved within SLA",
                render: (_, row) => rate(row.withinSla, row.slaSamples),
              },
            ]}
          />
        </>
      ) : null}
    </section>
  );
}
