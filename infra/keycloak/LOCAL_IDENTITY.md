# Identidade sintética local

O perfil `identity` sobe um Keycloak e um PostgreSQL próprios. O realm `fraud-engine-local` escuta em `127.0.0.1:8182`. A configuração usa HTTP de loopback e contas descartáveis para o teste local.

## Executar a verificação

Na raiz deste produto, com o Node de `.nvmrc`, Docker Compose e OpenSSL disponíveis:

```sh
bash scripts/check-local-identity.sh
```

O script gera senhas e segredos descartáveis no ambiente e cria um projeto Compose próprio. Ao terminar, remove somente os recursos desse projeto, inclusive o volume de identidade. Se a porta estiver ocupada, defina `KEYCLOAK_PORT` com uma porta livre. A CI executa o mesmo comando.

O teste acessa o discovery, envia as credenciais do usuário sintético ao formulário do Keycloak e captura o redirect sem segui-lo. O cliente confidencial `fraud-engine-web` troca o código com PKCE S256. A verificação usa a introspecção autenticada do cliente `fraud-engine-api` para avaliar emissor, audience, escopo `identity:read`, validade e status da sessão. O logout OIDC deve invalidar o access token anterior antes de expirar.

O script valida o fluxo de referência. A aplicação ainda precisa integrar a autenticação aos endpoints, a identidade de serviço e os grants contextuais. O perfil local não serve para hospedagem pública.

O Keycloak substitui os placeholders do realm por variáveis de ambiente na importação. O `--import-realm` ignora realms que já existem, por isso o teste usa um volume novo em cada execução. [Importação de realms](https://www.keycloak.org/server/importExport)
