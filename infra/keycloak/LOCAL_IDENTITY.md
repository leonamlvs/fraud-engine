# Identidade sintética local

O perfil `identity` sobe um Keycloak e um PostgreSQL próprios. O realm `fraud-engine-local` escuta em `127.0.0.1:8182`. A configuração usa HTTP de loopback e contas descartáveis para o teste local.

## Executar a verificação

Na raiz deste produto, com o Node de `.nvmrc`, Docker Compose e OpenSSL disponíveis:

```sh
npm ci --ignore-scripts --no-audit --no-fund
bash scripts/check-local-identity.sh
```

O script gera senhas e segredos descartáveis no ambiente e cria um projeto Compose próprio. Ao terminar, remove somente os recursos desse projeto, inclusive o volume de identidade. Se a porta estiver ocupada, defina `KEYCLOAK_PORT` com uma porta livre. A CI executa o mesmo comando.

O teste acessa o discovery, envia as credenciais do usuário sintético ao formulário do Keycloak e captura o redirect sem segui-lo. O cliente confidencial `fraud-engine-web` troca o código com PKCE S256. A verificação usa a introspecção autenticada do cliente `fraud-engine-api` para avaliar emissor, audience, escopo `identity:read`, validade e status da sessão. O logout OIDC deve invalidar o access token anterior antes de expirar.

## Identidade de serviço

O mesmo comando chama `GET /internal/service-context` com tokens obtidos por `client_credentials` das contas `fraud-engine-service-a` e `fraud-engine-service-b`. O recurso exige audience `fraud-engine-api` e escopo `service:context:read`. O Keycloak verifica a assinatura e a validade na introspecção autenticada. A API também confere emissor, tipo de token, audience, expiração, início de validade quando presente e escopo.

O recurso só fica disponível com `SERVICE_AUTH_ISSUER`, `SERVICE_AUTH_GRANTS_FILE` (caminho absoluto) e `KEYCLOAK_API_CLIENT_SECRET` configurados. Use o emissor do produto. A API aceita HTTP de loopback apenas fora de produção. O teste cria um registro temporário com os pares `clientId` e `subject` registrados no Keycloak:

```json
[
  {
    "clientId": "fraud-engine-service-a",
    "subject": "registered-keycloak-subject",
    "integrationId": "integration-a",
    "tenantId": "tenant-a"
  }
]
```

O servidor deriva `integrationId` e `tenantId` do registro. Atualize esse arquivo por substituição atômica e remova a entrada para revogar o grant sem esperar o token expirar. O modo local responde `403` a qualquer `X-Tenant-Id`, `X-Integration-Id` ou `X-Demo-Context`. Token inválido recebe `401`; indisponibilidade da introspecção ou do registro recebe `503` sem detalhes internos.

O perfil de identidade e o registro desta fatia servem para o desenvolvimento local. O BFF, o grant assinado da demo e a persistência de contexto serão incorporados nas fatias correspondentes.

O Keycloak substitui os placeholders do realm por variáveis de ambiente na importação. O `--import-realm` ignora realms que já existem, por isso o teste usa um volume novo em cada execução. [Importação de realms](https://www.keycloak.org/server/importExport)
