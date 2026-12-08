# Contratos — fraud-engine

**Baseline de desenho:** v0.3.0 + correções C02/C03 da v0.3.2. **Versão do contrato de avaliações:** 1.0.0.

Proprietário: API assessments/feedback/simulação, schema de decisão emitida e eventos de risco. O endpoint receptor de callback pertence ao cliente; testar compatibilidade com snapshot fixado.

## Avaliações e resultados v1

- [OpenAPI 3.1](openapi/v1/assessments.openapi.json) declara criação e consulta por ID ou versão comercial. [JSON Schema](openapi/v1/assessments.schema.json) descreve os corpos REST e o resultado publicado em callback.
- [Fixtures](fixtures/v1/) incluem entrada, aceite, consulta, erro de conflito e os resultados de callback, inclusive um exemplo incompatível para regressão do consumidor.
- `npm run test:contracts` valida o OpenAPI localmente e confere os formatos e invariantes das fixtures. Os endpoints de negócio ainda precisam ser implementados.

### Canonicalização e identidade

Validar o payload em UTF-8 antes de calcular o hash. O limite da requisição de criação é 16 KiB. No v1, IDs e códigos usam caracteres ASCII definidos no schema. Ordenar recursivamente as propriedades pela ordem lexicográfica ASCII e serializar em JSON compacto UTF-8. Ordenar `payments` pelo `paymentId` único antes da serialização. A ordem de chegada das parcelas ou propriedades não altera o hash SHA-256. Não preencher propriedades ausentes: um sinal ausente está indisponível e o schema rejeita `null` nos sinais opcionais. Excluir headers de transporte e trace do hash. O escopo autenticado vem do contexto do servidor, fora do corpo.

`requestId` identifica a intenção estável e faz parte do payload canônico. O POST retorna a mesma avaliação quando integração, escopo, versão comercial, intenção e hash são equivalentes, inclusive quando aceita outra chave. A chave adicional fica associada ao assessment antes do 202. Dentro do mesmo escopo de unicidade, uma chave já associada a intenção, versão ou hash diferente retorna conflito sem sobrescrever o vínculo. A consulta retorna o último resultado persistido no contexto autorizado.

As respostas de aceite e consulta distinguem um fluxo não-demo pelos dois campos demo nulos no fio. As chaves persistentes usam sentinelas não nulas distintas conforme a baseline. No callback, `decisionVersion` cresce por assessment para cada resultado publicável, inclusive `ERROR` e `CANCELLED` com decisão nula. `CANCELLED` inclui `ASSESSMENT_CANCELLED`. Score e evidências internas permanecem no motor.

Consumidores fixam a versão, a revisão de origem e a integridade. Feedback, eventos e demais contratos seguem nas respectivas fatias.
