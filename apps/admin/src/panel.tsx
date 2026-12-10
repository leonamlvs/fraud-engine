import { type DataProvider, Refine, useCustom } from "@refinedev/core";
import {
  Alert,
  Button,
  ConfigProvider,
  Flex,
  Layout,
  Select,
  Spin,
  Typography,
} from "antd";
import { useEffect, useState, type ReactNode } from "react";

export type Language = "pt" | "en";

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, cache: "no-store" });
  if (!response.ok) {
    const problem = (await response.json().catch(() => undefined)) as
      { code?: string } | undefined;
    throw Object.assign(new Error("Request failed"), {
      statusCode: response.status,
      code: problem?.code,
    });
  }
  return response.json() as Promise<T>;
}

async function unsupported(): Promise<never> {
  throw Object.assign(new Error("Unsupported operation"), { statusCode: 405 });
}

const dataProvider: DataProvider = {
  getApiUrl: () => "/v1/admin",
  getList: unsupported,
  getOne: unsupported,
  create: unsupported,
  update: unsupported,
  deleteOne: unsupported,
  custom: async ({ url, method }) => ({ data: await request(url, { method }) }),
};

export function Panel({
  title,
  children,
}: {
  title: Record<Language, string>;
  children: (lang: Language, roles: string[]) => ReactNode;
}) {
  return (
    <ConfigProvider
      theme={{
        token: {
          colorPrimary: "#21594c",
          colorText: "#17332e",
          colorBgLayout: "#f4f7f5",
          colorBorderSecondary: "#dce6e0",
          borderRadius: 8,
          fontFamily: "system-ui, sans-serif",
        },
      }}
    >
      <Refine dataProvider={dataProvider} options={{ disableTelemetry: true }}>
        <Operator title={title}>{children}</Operator>
      </Refine>
    </ConfigProvider>
  );
}

function Operator({
  title,
  children,
}: {
  title: Record<Language, string>;
  children: (lang: Language, roles: string[]) => ReactNode;
}) {
  const [language, setLanguage] = useState<Language>("pt");
  const pt = language === "pt";
  useEffect(() => {
    document.documentElement.lang = pt ? "pt-BR" : "en";
    document.title = title[language];
  }, [language, pt, title]);
  const { result, query } = useCustom<{ authorized: boolean; roles: string[] }>(
    {
      url: "/admin/auth/session",
      method: "get",
      queryOptions: { retry: false, refetchInterval: 30_000 },
    },
  );
  const [logoutError, setLogoutError] = useState(false);

  async function logout() {
    try {
      const { redirect } = await request<{ redirect: string }>(
        "/admin/auth/logout",
        { method: "POST" },
      );
      location.assign(redirect);
    } catch {
      setLogoutError(true);
    }
  }
  return (
    <Layout className="shell">
      <header className="header">
        <Flex justify="space-between" align="center" wrap gap={12}>
          <Typography.Title level={1}>{title[language]}</Typography.Title>
          <Flex gap={10} align="center">
            <Select
              aria-label={pt ? "Idioma" : "Language"}
              value={language}
              onChange={setLanguage}
              options={[
                { value: "pt", label: "Português" },
                { value: "en", label: "English" },
              ]}
            />
            {(result.data?.authorized || query.error?.statusCode === 403) && (
              <Button onClick={logout}>{pt ? "Sair" : "Sign out"}</Button>
            )}
          </Flex>
        </Flex>
      </header>
      <main>
        {logoutError && (
          <Alert
            type="error"
            showIcon
            message={pt ? "Não foi possível sair." : "Sign-out failed."}
          />
        )}
        {query.isPending ? (
          <Spin aria-label={pt ? "Carregando" : "Loading"} />
        ) : query.isError ? (
          <div className="login">
            {query.error?.statusCode === 403 ? (
              <Alert
                type="warning"
                showIcon
                message={
                  pt
                    ? "Seu usuário não tem acesso ao painel."
                    : "Your user does not have access to this panel."
                }
              />
            ) : query.error?.statusCode !== 401 ? (
              <Alert
                type="error"
                showIcon
                message={
                  pt
                    ? "Identidade temporariamente indisponível."
                    : "Identity is temporarily unavailable."
                }
              />
            ) : null}
            <Button type="primary" href="/admin/auth/login">
              {pt ? "Entrar com Keycloak" : "Sign in with Keycloak"}
            </Button>
          </div>
        ) : result.data?.authorized ? (
          children(language, result.data.roles)
        ) : null}
      </main>
    </Layout>
  );
}

export function dateTime(value: string, lang: Language) {
  return new Intl.DateTimeFormat(lang === "pt" ? "pt-BR" : "en", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value));
}

export function currency(minor: string | number, lang: Language) {
  return new Intl.NumberFormat(lang === "pt" ? "pt-BR" : "en", {
    style: "currency",
    currency: "BRL",
  }).format(Number(minor) / 100);
}
