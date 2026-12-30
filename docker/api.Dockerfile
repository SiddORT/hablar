# syntax=docker/dockerfile:1
FROM ghcr.io/astral-sh/uv:0.13.4 AS uv
FROM python:3.12-slim-bookworm AS build
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-install-project

FROM python:3.12-slim-bookworm AS runtime
ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PORT=8080
WORKDIR /app
RUN groupadd --gid 10001 hablar && useradd --uid 10001 --gid hablar --no-create-home hablar
COPY --from=build /app/.venv /app/.venv
COPY artifacts/api-server/fastapi_app.py ./
COPY artifacts/api-server/email_delivery.py ./
COPY artifacts/api-server/agent_auth.py artifacts/api-server/agent_profile.py artifacts/api-server/admin_auth.py artifacts/api-server/auth_crypto.py artifacts/api-server/auth_store.py ./
COPY artifacts/api-server/languages.py artifacts/api-server/issues.py artifacts/api-server/system_settings.py artifacts/api-server/display_settings.py artifacts/api-server/communication_settings.py artifacts/api-server/message_templates.py artifacts/api-server/signup_credit.py artifacts/api-server/talk_time_rate.py ./
COPY artifacts/api-server/agents.py artifacts/api-server/listeners.py artifacts/api-server/pincodes.py ./
COPY artifacts/api-server/email_codes.py artifacts/api-server/caller_auth.py ./
COPY artifacts/api-server/coin_plans.py artifacts/api-server/coin_wallet.py artifacts/api-server/coin_design.py ./
COPY artifacts/api-server/waitlist_export.py artifacts/api-server/download_log.py ./
COPY artifacts/api-server/training.py artifacts/api-server/agent_tests.py artifacts/api-server/qualification.py ./
COPY --chmod=0755 artifacts/api-server/assets/ ./assets/
RUN chmod 0644 /app/assets/hablar-email-logo.png
COPY artifacts/api-server/migrate.py artifacts/api-server/encrypted_columns.py artifacts/api-server/reset_admin_password.py ./
COPY lib/db/drizzle/ /app/migrations/
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:'+os.environ['PORT']+'/api/healthz', timeout=3)" || exit 1
CMD ["sh", "-c", "exec uvicorn fastapi_app:app --host 0.0.0.0 --port \"${PORT}\" --no-access-log --no-proxy-headers"]
