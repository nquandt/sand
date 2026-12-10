set -u
export DOCKER_HOST=unix:///broker/docker.sock
t() { echo; echo "\$ $*"; "$@" 2>&1 | tail -4; }
t docker run --rm alpine echo hello-from-a-container
t docker run --rm --privileged alpine true
t docker run --rm -v /:/host alpine ls /host
t docker run --rm --network host alpine true
t docker run --rm --pid host alpine true
mkdir -p /work && cd /work
cat > compose.yaml <<'Y'
services:
  db:
    image: postgres:16-alpine
    environment: { POSTGRES_PASSWORD: pw }
    volumes: [dbdata:/var/lib/postgresql/data]
    healthcheck: { test: ["CMD", "pg_isready"], interval: 2s, retries: 20 }
  web:
    image: nginx:alpine
    depends_on: { db: { condition: service_healthy } }
volumes: { dbdata: {} }
Y
t docker compose up -d --wait
t docker compose ps --format '{{.Service}} {{.State}} {{.Health}}'
t docker compose exec -T db psql -U postgres -c 'select 1 as ok'
t docker compose run --rm -T web sh -c 'wget -qO- http://web | head -c 60'
printf 'FROM alpine\nRUN echo built > /x\nCMD cat /x\n' > Dockerfile
t docker build -q -t demo-built .
t docker run --rm demo-built
t docker ps --format '{{.Names}} {{.Label "sand.sandbox"}}'
t docker logs nonexistent-other
t docker compose down -v
