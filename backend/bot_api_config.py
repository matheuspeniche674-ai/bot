"""
ARQUIVO CENTRAL DE CONFIGURAÇÃO DA LOGO, BOTÃO E DOMÍNIOS DAS PÁGINAS (API + BOT)

Como usar uma foto salva no seu computador (sem depender da internet/Google):
1. Copie a foto da sua logo para a pasta backend/assets/
   - Se salvar com o nome "logo.png" (ou logo.jpg / logo.webp), ela já carrega automaticamente!
   - Se usar outro nome (ex.: "minha-empresa.png"), escreva o nome abaixo em LOGO_URL.

Como configurar o domínio das páginas temporárias:
- Modo 1 domínio (recomendado — ex.: https://seudominio.com/pag?id=HOZOISJLT):
  Coloque apenas 1 domínio em PAGE_DOMAINS. Cada /landing cria uma página com um ID único novo no mesmo domínio, e /cancelar <ID> derruba só aquela página.
- Modo vários domínios:
  Liste vários domínios em PAGE_DOMAINS. Cada /landing pega um domínio livre diferente, e /cancelar <ID> derruba e libera o domínio.
"""

# Nome do arquivo salvo em backend/assets/ (ex.: "minha-logo.png")
# Deixe "" para detectar automaticamente logo.png / logo.jpg / logo.webp dentro de backend/assets/
LOGO_URL = ""

# Texto alternativo (acessibilidade) da sua logo
LOGO_ALT = "Logo"

# Link opcional ao clicar no botão laranja "Anunciar grátis" (deixe "" se não quiser redirecionar)
BOTAO_ANUNCIAR_URL = ""

# Domínio(s) das páginas temporárias criadas pelo /landing
# Para usar sempre o mesmo domínio mudando só o ID (/pag?id=...), coloque apenas 1 domínio:
# Exemplo: ["https://suportedevendaspay.com.br"]
PAGE_DOMAINS: list[str] = []

# Validade automática de cada página temporária em horas (0 = expira apenas ao usar /cancelar)
PAGE_TTL_HOURS = 24
