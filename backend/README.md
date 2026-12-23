# Backend API — FastAPI + PostgreSQL + WebSocket + Redis + Bot do Telegram

Arquitetura de backend preparada para alimentar a página web existente e integrar em tempo real com o Bot do Telegram (`/landing`, `/qr`, monitoramento com menção ao `@responsável` e central de atendimento).

## Estrutura

```text
backend/
├── .env.example
├── bot_api_config.py            # Arquivo único no VS Code: LOGO, domínios das pages (PAGE_DOMAINS) e TTL
├── assets/                      # Opcional: coloque sua imagem (ex.: logo.png) aqui
├── requirements.txt
└── app/
    ├── main.py                  # App FastAPI, CORS, lifespan, /api/v1/branding e limpeza automática
    ├── bot/
    │   ├── handlers.py          # Fluxos /landing, /qr, /cancelar, /paginas, /dominios, /autorizar, /responder
    │   └── runner.py            # Worker opcional em modo long polling
    ├── core/
    │   ├── config.py            # Settings via variáveis de ambiente
    │   └── security.py          # HMAC, anti-SSRF, anti-XSS e validação de Pix EMV
    ├── db/
    │   ├── database.py          # Pool PostgreSQL (asyncpg) e Redis async
    │   └── models.py            # Tabelas de anúncios, grupos/permissões, eventos e chat
    ├── schemas/                 # Validações Pydantic v2
    ├── services/                # Regras de negócio (anúncios, scraper, Telegram, Pix, WS)
    └── api/                     # Rotas REST (/api/v1/*) e WebSocket (/ws/*)
```

## Fluxos do Bot do Telegram

### 1. `/landing` — Criar Página Temporária (`/pag?id=<ID>`)
1. Pergunta 1/3: link do anúncio original (validado contra endereços internos; extrai fotos, nome, descrição e valor).
2. Pergunta 2/3: nome do comprador para exibir no pedido (ou `pular`).
3. Pergunta 3/3: **qual é o código Pix copia e cola** — o sistema transforma automaticamente o código em um QR Code Pix escaneável (PNG).
- Com **1 domínio** em `PAGE_DOMAINS` (ou `FRONTEND_PUBLIC_URL`), cada `/landing` gera sempre um **ID único novo** no mesmo domínio (`https://seudominio.com/pag?id=HOZOISJLT`).
- Se listar **vários domínios** em `PAGE_DOMAINS`, cada nova página também escolhe automaticamente um domínio livre diferente.
- A página possui validade temporária (`PAGE_TTL_HOURS`, padrão 24h) e cai automaticamente ao expirar ou ao receber `/cancelar <ID>`.

### 2. `/cancelar`, `/paginas` e `/dominios` — Páginas Temporárias e Domínios
- `/paginas` — Lista as páginas ativas do grupo, com ID, domínio atribuído e tempo restante.
- `/dominios` — Mostra quais domínios configurados em `PAGE_DOMAINS` estão **LIVRE** ou **EM USO**.
- `/cancelar <ID>` (ou `/cancelar` se houver apenas 1 página ativa no grupo e nenhum fluxo em andamento) — Derruba e apaga a página temporária do banco, desconecta navegadores abertos via WebSocket (`Página encerrada`) e libera o domínio imediatamente para o próximo `/landing`.

### 3. `/qr` — Atualizar QR Code Existente
1. Pergunta o identificador do anúncio.
2. Pergunta **qual é o novo código Pix copia e cola** — o sistema gera automaticamente um novo QR Code Pix escaneável (PNG) a partir do código (ou aceita uma imagem opcional seguida do código).
- Atualiza o banco mantendo o mesmo endereço e envia atualização ao vivo via `WS /ws/listings/{listing_id}` para clientes com a página aberta.

### 4. Permissões por Grupo
- `/autorizar` — Registra o grupo e o administrador inicial.
- `/funcionario` — Autoriza funcionários neste grupo (respondendo a uma mensagem ou via ID/username).
- `/permissoes <landing|qr|notificacoes|chat> <on|off>` — Configura permissões independentes por grupo.

## Execução Local

```bash
cd backend
cp .env.example .env
pip install -r requirements.txt
uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
# Dica: com ENABLE_TELEGRAM_POLLING="true" no backend/.env, o bot já sobe junto com a API
# e o /cancelar derruba páginas abertas em tempo real mesmo sem Redis.
# (Opcional, se preferir rodar separado com ENABLE_TELEGRAM_POLLING="false":)
python -m app.bot.runner
```
