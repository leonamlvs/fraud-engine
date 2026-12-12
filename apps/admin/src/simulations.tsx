import { useCustom } from "@refinedev/core";
import {
  Alert,
  Button,
  InputNumber,
  Select,
  Slider,
  Spin,
  Typography,
} from "antd";
import { useState, type FormEvent } from "react";
import { request, type Language } from "./panel";

const endpoint = "/v1/simulations";
type Thresholds = { review: number; decline: number };
type Revision = { version: string; thresholds: Thresholds };
type Options = {
  revisions: Revision[];
  activeVersion: string | null;
  defaultSeed: number;
  maxSize: number;
};
type Rate = { value: number | null; denominator: number };
const metricLabels = {
  falsePositiveRate: ["Taxa de falsos positivos", "False positive rate"],
  falseNegativeRate: ["Taxa de falsos negativos", "False negative rate"],
  precision: ["Precisão", "Precision"],
  recall: ["Sensibilidade (recall)", "Recall"],
  reviewRate: ["Taxa de revisão", "Review rate"],
  binaryCoverage: ["Cobertura binária", "Binary coverage"],
} as const;
type Bin = { from: number; to: number; FRAUD: number; LEGITIMATE: number };
type PolicyResult = Revision & {
  counts: { APPROVE: number; REVIEW: number; DECLINE: number };
  errors?: number;
  confusionMatrix: { tp: number; fp: number; tn: number; fn: number };
  metrics: Record<keyof typeof metricLabels, Rate>;
  scoreDistribution: Bin[];
  reasons: { id: string; reason: string; count: number }[];
};
type Report = {
  runId: string;
  result: {
    dataset: { version: string; seed: number; size: number };
    a: PolicyResult;
    b: PolicyResult;
  };
};

export function Simulations({ lang }: { lang: Language }) {
  const pt = lang === "pt";
  const { result, query } = useCustom<Options>({
    url: endpoint,
    method: "get",
    queryOptions: { retry: false },
  });
  if (query.isPending)
    return <Spin aria-label={pt ? "Carregando" : "Loading"} />;
  if (query.isError)
    return (
      <Alert
        showIcon
        type="error"
        message={
          pt
            ? "Não foi possível carregar as políticas."
            : "Policies could not be loaded."
        }
      />
    );
  if (!result.data?.revisions?.length)
    return (
      <Alert
        showIcon
        type="info"
        message={
          pt
            ? "Nenhuma política publicada está disponível."
            : "No published policies are available."
        }
      />
    );
  return <SimulationForm lang={lang} options={result.data} />;
}

function SimulationForm({
  lang,
  options,
}: {
  lang: Language;
  options: Options;
}) {
  const pt = lang === "pt";
  const { revisions, activeVersion, defaultSeed, maxSize } = options;
  const first =
    revisions.find(({ version }) => version === activeVersion) ?? revisions[0]!;
  const second =
    revisions.find(({ version }) => version !== first.version) ?? first;
  const [aVersion, setA] = useState(first.version);
  const [bVersion, setB] = useState(second.version);
  const [thresholds, setThresholds] = useState(second.thresholds);
  const [seed, setSeed] = useState<number | null>(defaultSeed);
  const [size, setSize] = useState<number | null>(maxSize);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string>();
  const [report, setReport] = useState<Report>();

  const valid =
    seed !== null &&
    Number.isInteger(seed) &&
    seed >= 0 &&
    seed <= 0xffff_ffff &&
    size !== null &&
    Number.isInteger(size) &&
    size >= 1 &&
    size <= maxSize;
  const choices = revisions.map(({ version }) => ({
    value: version,
    label:
      version === activeVersion
        ? `${version} (${pt ? "ativa" : "active"})`
        : version,
  }));
  const reviewLabel = pt ? "Limite de revisão de B" : "B review threshold";
  const declineLabel = pt ? "Limite de recusa de B" : "B decline threshold";

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || running) return;
    setRunning(true);
    setError(undefined);
    setReport(undefined);
    try {
      setReport(
        await request<Report>(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ aVersion, bVersion, seed, size, thresholds }),
        }),
      );
    } catch (failure) {
      const status = (failure as { statusCode?: number })?.statusCode;
      setError(
        status === 429
          ? pt
            ? "Cota de simulações atingida. Tente novamente em alguns minutos."
            : "Simulation quota reached. Try again in a few minutes."
          : pt
            ? "Não foi possível executar a simulação."
            : "The simulation could not run.",
      );
    } finally {
      setRunning(false);
    }
  }

  return (
    <>
      <section
        className="panel"
        aria-label={pt ? "Configurar simulação" : "Configure simulation"}
      >
        <Typography.Title level={2}>
          {pt ? "Comparar políticas A/B" : "Compare policies A/B"}
        </Typography.Title>
        <Typography.Paragraph>
          {pt
            ? "As duas versões avaliam a mesma amostra sintética. Os ajustes em B valem só para esta execução, e as regras com ação explícita continuam definindo a decisão mínima."
            : "Both versions evaluate the same synthetic sample. Changes to B apply only to this run, and rules with explicit actions still set the minimum decision."}
        </Typography.Paragraph>
        <form onSubmit={(event) => void run(event)}>
          <div className="simulation-controls">
            <label htmlFor="policy-a">
              {pt ? "Versão A" : "Version A"}
              <Select
                id="policy-a"
                value={aVersion}
                onChange={setA}
                options={choices}
                virtual={false}
              />
            </label>
            <label htmlFor="policy-b">
              {pt ? "Versão B" : "Version B"}
              <Select
                id="policy-b"
                value={bVersion}
                options={choices}
                virtual={false}
                onChange={(version) => {
                  const selected = revisions.find(
                    (revision) => revision.version === version,
                  );
                  if (selected) {
                    setB(version);
                    setThresholds(selected.thresholds);
                  }
                }}
              />
            </label>
            <label htmlFor="simulation-seed">
              Seed
              <InputNumber
                id="simulation-seed"
                min={0}
                max={0xffff_ffff}
                precision={0}
                value={seed}
                onChange={setSeed}
              />
            </label>
            <label htmlFor="simulation-size">
              {pt ? "Casos sintéticos" : "Synthetic cases"}
              <InputNumber
                id="simulation-size"
                min={1}
                max={maxSize}
                precision={0}
                value={size}
                onChange={setSize}
              />
            </label>
            <div>
              <span>
                {reviewLabel} · {thresholds.review}
              </span>
              <Slider
                ariaLabelForHandle={reviewLabel}
                tooltip={{ open: false }}
                min={1}
                max={thresholds.decline - 1}
                value={thresholds.review}
                onChange={(review) => setThresholds({ ...thresholds, review })}
              />
            </div>
            <div>
              <span>
                {declineLabel} · {thresholds.decline}
              </span>
              <Slider
                ariaLabelForHandle={declineLabel}
                tooltip={{ open: false }}
                min={thresholds.review + 1}
                max={100}
                value={thresholds.decline}
                onChange={(decline) =>
                  setThresholds({ ...thresholds, decline })
                }
              />
            </div>
          </div>
          <Button
            htmlType="submit"
            type="primary"
            loading={running}
            disabled={!valid}
          >
            {pt ? "Executar simulação" : "Run simulation"}
          </Button>
        </form>
        {error && (
          <Alert
            className="simulation-status"
            showIcon
            type="error"
            message={error}
          />
        )}
      </section>
      {report && (
        <section
          className="simulation-status"
          aria-label={pt ? "Resultado da simulação" : "Simulation result"}
        >
          <Typography.Paragraph role="status">
            {report.result.dataset.version} · seed {report.result.dataset.seed}{" "}
            · {report.result.dataset.size} {pt ? "casos" : "cases"} ·{" "}
            {report.runId}
          </Typography.Paragraph>
          <div className="desk">
            <Results lang={lang} side="A" result={report.result.a} />
            <Results lang={lang} side="B" result={report.result.b} />
          </div>
        </section>
      )}
    </>
  );
}

function Results({
  lang,
  side,
  result,
}: {
  lang: Language;
  side: string;
  result: PolicyResult;
}) {
  const pt = lang === "pt";
  const numberLocale = pt ? "pt-BR" : "en";
  const percent = new Intl.NumberFormat(numberLocale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const integer = new Intl.NumberFormat(numberLocale);
  const { tp, fp, tn, fn } = result.confusionMatrix;
  const classes = ["LEGITIMATE", "FRAUD"] as const;
  const classNames = pt ? ["Legítimo", "Fraude"] : ["Legitimate", "Fraud"];
  const totals = classes.map((label) =>
    result.scoreDistribution.reduce((sum, bin) => sum + bin[label], 0),
  );

  return (
    <article className="panel">
      <Typography.Title level={3}>
        {side} · {result.version}
      </Typography.Title>
      <Typography.Paragraph>
        {pt ? "Limites de revisão / recusa" : "Review / decline thresholds"} ·{" "}
        {result.thresholds.review} / {result.thresholds.decline}
      </Typography.Paragraph>
      <dl className="simulation-counts">
        {Object.entries(result.counts).map(([decision, count]) => (
          <div key={decision}>
            <dt>{decision}</dt>
            <dd>{integer.format(count)}</dd>
          </div>
        ))}
        {result.errors ? (
          <div>
            <dt>ERROR</dt>
            <dd>{integer.format(result.errors)}</dd>
          </div>
        ) : null}
      </dl>
      <table className="simulation-table">
        <caption>{pt ? "Matriz de confusão" : "Confusion matrix"}</caption>
        <thead>
          <tr>
            <th scope="col">{pt ? "Classe real" : "Actual class"}</th>
            <th scope="col">APPROVE</th>
            <th scope="col">DECLINE</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">{classNames[0]}</th>
            <td>{integer.format(tn)}</td>
            <td>{integer.format(fp)}</td>
          </tr>
          <tr>
            <th scope="row">{classNames[1]}</th>
            <td>{integer.format(fn)}</td>
            <td>{integer.format(tp)}</td>
          </tr>
        </tbody>
      </table>
      <dl className="simulation-metrics">
        {(Object.keys(metricLabels) as (keyof typeof metricLabels)[]).map(
          (key) => {
            const { value, denominator } = result.metrics[key];
            return (
              <div key={key}>
                <dt>{metricLabels[key][pt ? 0 : 1]}</dt>
                <dd>
                  {value === null
                    ? "N/A"
                    : `${percent.format(value)} (n=${integer.format(denominator)})`}
                </dd>
              </div>
            );
          },
        )}
      </dl>
      <table className="simulation-table">
        <caption>
          {pt
            ? "Distribuição do score por classe real"
            : "Score distribution by actual class"}
        </caption>
        <thead>
          <tr>
            <th scope="col">Score</th>
            {classNames.map((name) => (
              <th key={name} scope="col">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.scoreDistribution.map((bin) => (
            <tr key={bin.from}>
              <th scope="row">
                {bin.from}–{bin.to}
              </th>
              {classes.map((label, index) => {
                const total = totals[index] ?? 0;
                const fraction = total ? bin[label] / total : 0;
                return (
                  <td key={label}>
                    <span
                      className={`simulation-bar ${label.toLowerCase()}`}
                      aria-hidden="true"
                    >
                      <span style={{ width: `${fraction * 100}%` }} />
                    </span>
                    {total
                      ? `${integer.format(bin[label])} · ${percent.format(fraction)}`
                      : "N/A"}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <Typography.Title level={4}>
        {pt ? "Motivos acionados" : "Matched reasons"}
      </Typography.Title>
      {result.reasons.length ? (
        <ul>
          {result.reasons.map(({ id, reason, count }) => (
            <li key={id}>
              {reason} · {integer.format(count)}
            </li>
          ))}
        </ul>
      ) : (
        <p>{pt ? "Nenhuma regra acionada." : "No rules matched."}</p>
      )}
    </article>
  );
}
