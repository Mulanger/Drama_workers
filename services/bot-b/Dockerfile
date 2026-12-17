FROM python:3.12-slim AS build
WORKDIR /install
COPY services/bot-b/requirements.txt services/bot-b/requirements-media.txt ./
RUN pip install --no-cache-dir --prefix=/install -r requirements.txt -r requirements-media.txt

FROM python:3.12-slim AS runtime
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 botb \
    && mkdir -p /tmp/bot-b /opt/whisper \
    && chown botb:botb /tmp/bot-b /opt/whisper
COPY --from=build /install /usr/local
COPY services/bot-b/app ./app
USER botb
ENV PORT=8082
ENV TEMP_ROOT=/tmp/bot-b
ENV WHISPER_MODEL=tiny
ENV WHISPER_CACHE=/opt/whisper
EXPOSE 8082
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8082"]
