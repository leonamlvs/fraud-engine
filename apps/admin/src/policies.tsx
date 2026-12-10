import { useCustom } from "@refinedev/core";
import {
  Alert,
  Button,
  Flex,
  Input,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Typography,
} from "antd";
import { useState } from "react";
import { dateTime, request, type Language } from "./panel";

const endpoint = "/v1/admin/policies";
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const initialCases = pretty([
  {
    name: "routine-order",
    signals: {
      "features.ordersLastHour": 1,
      "features.deviceScore": 0,
      "features.bureauScore": 0,
      "features.riskScore": 0,
    },
    expected: "APPROVE",
  },
  {
    name: "missing-device",
    signals: {
      "features.ordersLastHour": 1,
      "features.bureauScore": 0,
      "features.riskScore": 0,
    },
    expected: null,
  },
]);

type Change = {
  id: string;
  kind: "PUBLISH" | "ROLLBACK";
  state: "DRAFT" | "PENDING_APPROVAL" | "APPROVED" | "REJECTED" | "PUBLISHED";
  digest: string;
  justification: string;
  createdAt: string;
  mayEdit: boolean;
  mayReview: boolean;
  mayPublish: boolean;
};
type Overview = {
  active: { activationId: string; version: string; definition: unknown };
  versions: string[];
  changes: Change[];
};
type Detail = Change & {
  baseVersion: string;
  definition: unknown;
  diff: { path: string; before: unknown; after: unknown }[];
  tests: { cases: { name: string; actual: string | null }[] } | null;
  history: {
    action: string;
    actor: string;
    justification: string;
    at: string;
    digest: string;
  }[];
  activation: { version: string; at: string } | null;
};

const states = {
  DRAFT: ["Rascunho", "Draft"],
  PENDING_APPROVAL: ["Aguardando aprovação", "Pending approval"],
  APPROVED: ["Aprovada", "Approved"],
  REJECTED: ["Rejeitada", "Rejected"],
  PUBLISHED: ["Publicada", "Published"],
} as const;

function post<T>(path: string, value: unknown) {
  return request<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  });
}

function errorMessage(error: unknown, pt: boolean) {
  if (error instanceof SyntaxError)
    return pt ? "Informe JSON válido." : "Enter valid JSON.";
  const code = (error as { code?: string })?.code;
  switch (code) {
    case "POLICY_ACTIVATION_CONFLICT":
      return pt
        ? "A política ativa mudou. Abra uma nova proposta sobre a versão atual."
        : "The active policy changed. Open a new proposal against the current version.";
    case "POLICY_CHANGE_CONFLICT":
      return pt
        ? "A proposta mudou ou não contém alterações."
        : "The proposal changed or has no differences.";
    case "POLICY_TEST_FAILED":
      return pt
        ? "Um resultado não correspondeu ao esperado. Revise os testes."
        : "A result differed from its expected outcome. Review the tests.";
    case "INVALID_POLICY":
    case "INVALID_REQUEST":
      return pt
        ? "Revise a definição, a justificativa e os casos de teste."
        : "Check the definition, justification and test cases.";
    case "POLICY_FORBIDDEN":
    case "POLICY_SEPARATION_REQUIRED":
      return pt
        ? "Sua conta não pode realizar esta ação."
        : "Your account cannot perform this action.";
    default:
      return pt
        ? "A operação não pôde ser concluída."
        : "The operation could not be completed.";
  }
}

export function Policies({
  lang,
  author,
}: {
  lang: Language;
  author: boolean;
}) {
  const pt = lang === "pt";
  const [selection, select] = useState<string>();
  const [draft, drafting] = useState(false);
  const { result, query } = useCustom<Overview>({
    url: endpoint,
    method: "get",
    queryOptions: { retry: false },
  });
  const overview = result.data;
  if (query.isError)
    return (
      <Alert showIcon type="error" message={errorMessage(query.error, pt)} />
    );
  if (query.isPending)
    return (
      <Spin aria-label={pt ? "Carregando políticas" : "Loading policies"} />
    );
  if (!overview?.active) return null;

  function created(id: string) {
    select(id);
    drafting(false);
    void query.refetch();
  }

  return (
    <div className="desk">
      <section className="panel">
        <Flex
          className="controls"
          justify="space-between"
          align="center"
          wrap
          gap={10}
        >
          <Typography.Title level={2}>
            {pt ? "Políticas" : "Policies"}
          </Typography.Title>
          {author && (
            <Button
              type="primary"
              onClick={() => {
                select(undefined);
                drafting(true);
              }}
            >
              {pt ? "Nova proposta" : "New proposal"}
            </Button>
          )}
        </Flex>
        <Typography.Paragraph>
          {pt ? "Versão ativa" : "Active version"}{" "}
          <Tag color="green">{overview.active.version}</Tag>
        </Typography.Paragraph>
        <Table<Change>
          rowKey="id"
          size="small"
          dataSource={overview.changes}
          scroll={{ x: 460 }}
          pagination={{ pageSize: 8, showSizeChanger: false }}
          columns={[
            {
              title: pt ? "Proposta" : "Proposal",
              dataIndex: "id",
              render: (id: string) => (
                <Button
                  type="link"
                  onClick={() => {
                    drafting(false);
                    select(id);
                  }}
                >
                  {id.slice(0, 8)}
                </Button>
              ),
            },
            {
              title: pt ? "Tipo" : "Type",
              dataIndex: "kind",
              render: (kind: Change["kind"]) =>
                kind === "ROLLBACK"
                  ? pt
                    ? "Reversão"
                    : "Rollback"
                  : pt
                    ? "Revisão"
                    : "Revision",
            },
            {
              title: pt ? "Estado" : "Status",
              dataIndex: "state",
              render: (state: Change["state"]) => states[state][pt ? 0 : 1],
            },
            {
              title: pt ? "Data" : "Date",
              dataIndex: "createdAt",
              render: (value: string) => dateTime(value, lang),
            },
          ]}
        />
      </section>
      {draft && (
        <DraftForm
          key={overview.active.activationId}
          lang={lang}
          overview={overview}
          created={created}
        />
      )}
      {selection && (
        <Proposal
          key={selection}
          id={selection}
          lang={lang}
          activationId={overview.active.activationId}
          updated={() => void query.refetch()}
        />
      )}
    </div>
  );
}

function DraftForm({
  overview,
  lang,
  created,
}: {
  overview: Overview;
  lang: Language;
  created: (id: string) => void;
}) {
  const pt = lang === "pt";
  const [kind, setKind] = useState<Change["kind"]>("PUBLISH");
  const [target, setTarget] = useState<string>();
  const [definition, setDefinition] = useState(
    pretty(overview.active.definition),
  );
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function save() {
    setBusy(true);
    setError(undefined);
    try {
      const { id } = await post<{ id: string }>(endpoint + "/changes", {
        kind,
        baseActivationId: overview.active.activationId,
        justification: reason,
        ...(kind === "PUBLISH"
          ? { definition: JSON.parse(definition) }
          : { targetVersion: target }),
      });
      created(id);
    } catch (failure) {
      setError(errorMessage(failure, pt));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <Typography.Title level={2}>
        {pt ? "Nova proposta" : "New proposal"}
      </Typography.Title>
      <Flex vertical gap={12}>
        <Select
          value={kind}
          onChange={setKind}
          aria-label={pt ? "Tipo da proposta" : "Proposal type"}
          options={[
            {
              value: "PUBLISH",
              label: pt ? "Revisão de política" : "Policy revision",
            },
            {
              value: "ROLLBACK",
              label: pt ? "Reverter versão" : "Roll back version",
            },
          ]}
        />
        {kind === "PUBLISH" ? (
          <Input.TextArea
            rows={12}
            className="json-editor"
            value={definition}
            aria-label={pt ? "Definição JSON" : "Policy JSON"}
            onChange={(event) => setDefinition(event.target.value)}
          />
        ) : (
          <Select
            value={target}
            onChange={setTarget}
            aria-label={pt ? "Versão anterior" : "Previous version"}
            placeholder={pt ? "Versão anterior" : "Previous version"}
            options={overview.versions
              .filter((version) => version !== overview.active.version)
              .map((version) => ({ value: version, label: version }))}
          />
        )}
        <Input.TextArea
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          aria-label={pt ? "Justificativa da proposta" : "Proposal reason"}
          placeholder={pt ? "Justificativa da proposta" : "Proposal reason"}
        />
        {error && <Alert showIcon type="error" message={error} />}
        <Button
          type="primary"
          loading={busy}
          disabled={!reason.trim() || (kind === "ROLLBACK" && !target)}
          onClick={() => void save()}
        >
          {pt ? "Salvar rascunho" : "Save draft"}
        </Button>
      </Flex>
    </section>
  );
}

function Proposal({
  id,
  lang,
  activationId,
  updated,
}: {
  id: string;
  lang: Language;
  activationId: string;
  updated: () => void;
}) {
  const pt = lang === "pt";
  const path = endpoint + "/changes/" + id;
  const { result, query } = useCustom<Detail>({
    url: path,
    method: "get",
    queryOptions: { retry: false },
  });
  const item = result.data;
  if (query.isError)
    return (
      <Alert showIcon type="error" message={errorMessage(query.error, pt)} />
    );
  if (query.isPending)
    return (
      <Spin aria-label={pt ? "Carregando proposta" : "Loading proposal"} />
    );
  if (!item?.id) return null;
  return (
    <section className="panel">
      <Typography.Title level={2}>
        {pt ? "Proposta" : "Proposal"} {id.slice(0, 8)}
      </Typography.Title>
      <Tag>{states[item.state][pt ? 0 : 1]}</Tag>
      {item.activation && <Tag color="green">{item.activation.version}</Tag>}
      <Typography.Paragraph>{item.justification}</Typography.Paragraph>
      <Typography.Title level={3}>
        {pt ? "Diferenças" : "Differences"}
      </Typography.Title>
      <Typography.Text code>{item.baseVersion}</Typography.Text>
      {item.diff.length ? (
        <Table
          rowKey="path"
          size="small"
          pagination={false}
          dataSource={item.diff}
          columns={[
            { title: pt ? "Campo" : "Field", dataIndex: "path" },
            {
              title: pt ? "Antes" : "Before",
              dataIndex: "before",
              render: (value: unknown) => (
                <pre className="evidence">{pretty(value)}</pre>
              ),
            },
            {
              title: pt ? "Proposta" : "Proposed",
              dataIndex: "after",
              render: (value: unknown) => (
                <pre className="evidence">{pretty(value)}</pre>
              ),
            },
          ]}
          scroll={{ x: 450 }}
        />
      ) : (
        <p>
          {pt
            ? "Mesmo conteúdo da versão base."
            : "Same content as the base revision."}
        </p>
      )}
      <Actions
        key={item.digest + item.state}
        item={item}
        path={path}
        lang={lang}
        activationId={activationId}
        updated={() => {
          void query.refetch();
          updated();
        }}
      />
      {item.tests && (
        <>
          <Typography.Title level={3}>
            {pt ? "Testes aprovados" : "Passed tests"}
          </Typography.Title>
          <ul>
            {item.tests.cases.map((test) => (
              <li key={test.name}>
                {test.name} · {test.actual ?? "ERROR"}
              </li>
            ))}
          </ul>
        </>
      )}
      <Typography.Title level={3}>
        {pt ? "Auditoria" : "Audit history"}
      </Typography.Title>
      <ul className="evidence">
        {item.history.map((event, index) => (
          <li key={index}>
            {dateTime(event.at, lang)} · {event.action} · {event.actor} ·{" "}
            {event.justification}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Actions({
  item,
  path,
  lang,
  activationId,
  updated,
}: {
  item: Detail;
  path: string;
  lang: Language;
  activationId: string;
  updated: () => void;
}) {
  const pt = lang === "pt";
  const [tests, setTests] = useState(initialCases);
  const [definition, setDefinition] = useState(pretty(item.definition));
  const [draftReason, setDraftReason] = useState(item.justification);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const edited =
    definition !== pretty(item.definition) ||
    draftReason !== item.justification;

  async function send(action: string) {
    setBusy(true);
    setError(undefined);
    try {
      const payload =
        action === "edit"
          ? { definition: JSON.parse(definition), justification: draftReason }
          : action === "submit"
            ? { tests: JSON.parse(tests) }
            : {
                justification: reason,
                ...(action === "publish"
                  ? { expectedActivationId: activationId }
                  : {}),
              };
      await post(path + "/actions", {
        action,
        digest: item.digest,
        ...payload,
      });
      updated();
    } catch (failure) {
      setError(errorMessage(failure, pt));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Flex vertical gap={12} className="policy-actions">
      {item.mayEdit && (
        <>
          {item.kind === "PUBLISH" && (
            <>
              <Input.TextArea
                rows={10}
                className="json-editor"
                value={definition}
                aria-label={pt ? "Definição JSON" : "Policy JSON"}
                onChange={(event) => setDefinition(event.target.value)}
              />
              <Input.TextArea
                maxLength={500}
                value={draftReason}
                onChange={(event) => setDraftReason(event.target.value)}
                aria-label={
                  pt ? "Justificativa da proposta" : "Proposal reason"
                }
              />
              <Button
                disabled={busy || !edited || !draftReason.trim()}
                onClick={() => void send("edit")}
              >
                {pt ? "Salvar alterações" : "Save changes"}
              </Button>
            </>
          )}
          <label>
            {pt ? "Casos de teste JSON" : "JSON test cases"}
            <Input.TextArea
              rows={8}
              className="json-editor"
              value={tests}
              onChange={(event) => setTests(event.target.value)}
            />
          </label>
          <Button
            type="primary"
            disabled={busy || edited}
            onClick={() => void send("submit")}
          >
            {pt ? "Solicitar aprovação" : "Request approval"}
          </Button>
        </>
      )}
      {(item.mayReview || item.mayPublish) && (
        <Input.TextArea
          maxLength={500}
          value={reason}
          placeholder={pt ? "Justificativa da ação" : "Action reason"}
          aria-label={pt ? "Justificativa da ação" : "Action reason"}
          onChange={(event) => setReason(event.target.value)}
        />
      )}
      {item.mayReview && (
        <Space wrap>
          <Button
            type="primary"
            disabled={busy || !reason.trim()}
            onClick={() => void send("approve")}
          >
            {pt ? "Aprovar proposta" : "Approve proposal"}
          </Button>
          <Button
            danger
            disabled={busy || !reason.trim()}
            onClick={() => void send("reject")}
          >
            {pt ? "Rejeitar proposta" : "Reject proposal"}
          </Button>
        </Space>
      )}
      {item.mayPublish && (
        <Button
          type="primary"
          disabled={busy || !reason.trim()}
          onClick={() => void send("publish")}
        >
          {item.kind === "ROLLBACK"
            ? pt
              ? "Aplicar reversão"
              : "Apply rollback"
            : pt
              ? "Publicar versão"
              : "Publish version"}
        </Button>
      )}
      {error && <Alert showIcon type="error" message={error} />}
    </Flex>
  );
}
