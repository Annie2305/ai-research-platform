FROM python:3.12.12-slim-bookworm
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 \
    SIMULATOR_OPENAPI_PATH=/app/simulator-service.openapi.yaml

COPY apps/mock-simulator/requirements.txt ./
RUN pip install --no-cache-dir --disable-pip-version-check -r requirements.txt
COPY apps/mock-simulator/mock_simulator ./mock_simulator
COPY apps/mock-simulator/fixtures ./fixtures
COPY docs/api/simulator-service.openapi.yaml ./

USER 1000:1000
EXPOSE 8080
CMD ["python", "-m", "mock_simulator"]
