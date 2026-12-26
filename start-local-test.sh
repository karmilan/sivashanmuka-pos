#!/usr/bin/env bash
set -e

if [ "$(docker inspect -f '{{.State.Running}}' yuva-pos-test-db)" != "true" ]; then
  echo "Starting test database..."
  docker start yuva-pos-test-db
fi

echo "Starting POS application..."
docker compose --env-file .env.docker-test up -d

echo "POS application started."
echo "Open: http://localhost:8080"


# start cmd
# bash start-local-test.sh