import { useCustom } from "@refinedev/core";
import { Alert, Descriptions, Select, Space, Spin, Typography } from "antd";
import { useState } from "react";
import { dateTime, type Language } from "./panel";

type Rate = { value: number | null; denominator: number };
type Analytics = {
  asOf: string;
  total: number;
  matured: number;
  labeled: number;
  unlabeledMatured: number;
  conflicting: number;
  approved: number;
  declined: number;
  initialApproved: number;
  initialDeclined: number;
  initialReview: number;
  pendingReview: number;
  disputed: number;
  lostDisputes: number;
  falsePositiveRate: Rate;
  falseNegativeRate: Rate;
  precision: Rate;
  recall: Rate;
  labelCoverage: Rate;
  binaryCoverage: Rate;
  coverageByDecision: { approved: Rate; declined: Rate; pendingReview: Rate };
};

export function FeedbackAnalytics({ lang }: { lang: Language }) {
  const pt = lang === "pt";
  const [maturity, setMaturity] = useState(7);
  const [days, setDays] = useState(30);
  const { result, query } = useCustom<Analytics>({
    url: `/v1/admin/feedback?days=${days}&maturityDays=${maturity}`,
    method: "get",
    queryOptions: { retry: false, refetchInterval: 10_000 },
  });
  const data = result.data;
  const percent = new Intl.NumberFormat(pt ? "pt-BR" : "en", {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const rate = ({ value, denominator }: Rate) =>
    value === null ? "N/A" : `${percent.format(value)} (n=${denominator})`;
  const count = (name: string, value: number) => ({
    key: name,
    label: name,
    children: value,
  });
  return (
    <section className="panel">
      <Typography.Title level={2}>
        {pt ? "Resultados observados" : "Observed outcomes"}
      </Typography.Title>
      <Typography.Paragraph>
        {pt
          ? "As taxas são calculadas sobre avaliações maduras com rótulo confirmado. Uma disputa, por si só, deixa o resultado desconhecido."
          : "Rates use mature assessments with confirmed labels. A dispute alone leaves the outcome unknown."}
      </Typography.Paragraph>
      <Space wrap className="controls">
        <Select
          aria-label={pt ? "Período" : "Period"}
          value={days}
          onChange={setDays}
          options={[7, 30, 90].map((value) => ({
            value,
            label: `${value} ${pt ? "dias de histórico" : "days of history"}`,
          }))}
        />
        <Select
          aria-label={pt ? "Maturação" : "Maturity"}
          value={maturity}
          onChange={setMaturity}
          options={[0, 7, 14, 30].map((value) => ({
            value,
            label: `${value} ${pt ? "dias de maturação" : "day maturity"}`,
          }))}
        />
      </Space>
      {query.isPending ? (
        <Spin />
      ) : query.isError ? (
        <Alert
          showIcon
          type="error"
          message={
            pt
              ? "Não foi possível consultar os resultados."
              : "Outcomes could not be loaded."
          }
        />
      ) : (
        data?.asOf && (
          <>
            <Typography.Paragraph type="secondary">
              {pt ? "Calculado em" : "Calculated at"} ·{" "}
              {dateTime(data.asOf, lang)}
            </Typography.Paragraph>
            <Descriptions
              bordered
              size="small"
              column={{ xs: 1, sm: 2, lg: 3 }}
              items={[
                count(pt ? "Avaliações" : "Assessments", data.total),
                count(
                  pt ? "Aprovações finais" : "Final approvals",
                  data.approved,
                ),
                count(pt ? "Recusas finais" : "Final declines", data.declined),
                count(
                  pt ? "Aprovações iniciais" : "Initial approvals",
                  data.initialApproved,
                ),
                count(
                  pt ? "Recusas iniciais" : "Initial declines",
                  data.initialDeclined,
                ),
                count(
                  pt ? "Revisões iniciais" : "Initial reviews",
                  data.initialReview,
                ),
                count(
                  pt ? "Ainda em revisão" : "Still in review",
                  data.pendingReview,
                ),
                count(pt ? "Com disputa" : "With dispute", data.disputed),
                count(
                  pt ? "Com disputa perdida" : "With lost dispute",
                  data.lostDisputes,
                ),
                count(
                  pt ? "Avaliações maduras" : "Mature assessments",
                  data.matured,
                ),
                count(
                  pt ? "Maduras com rótulo" : "Labeled mature cases",
                  data.labeled,
                ),
                count(
                  pt ? "Maduras sem rótulo" : "Unlabeled mature cases",
                  data.unlabeledMatured,
                ),
                count(
                  pt ? "Rótulos conflitantes" : "Conflicting labels",
                  data.conflicting,
                ),
                ...(
                  [
                    [
                      pt ? "Cobertura de rótulos" : "Label coverage",
                      data.labelCoverage,
                    ],
                    [
                      pt ? "Cobertura binária" : "Binary coverage",
                      data.binaryCoverage,
                    ],
                    [
                      pt ? "Cobertura de aprovadas" : "Approval coverage",
                      data.coverageByDecision.approved,
                    ],
                    [
                      pt ? "Cobertura de recusadas" : "Decline coverage",
                      data.coverageByDecision.declined,
                    ],
                    [
                      pt ? "Cobertura em revisão" : "Pending review coverage",
                      data.coverageByDecision.pendingReview,
                    ],
                    [
                      pt ? "Taxa de falsos positivos" : "False positive rate",
                      data.falsePositiveRate,
                    ],
                    [
                      pt ? "Taxa de falsos negativos" : "False negative rate",
                      data.falseNegativeRate,
                    ],
                    [pt ? "Precisão" : "Precision", data.precision],
                    [pt ? "Sensibilidade" : "Recall", data.recall],
                  ] as const
                ).map(([name, metric]) => ({
                  key: name,
                  label: name,
                  children: rate(metric),
                })),
              ]}
            />
          </>
        )
      )}
    </section>
  );
}
