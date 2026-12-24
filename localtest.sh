#!/bin/bash
# Start the services the test suites need, as the `test` job of .github/workflows/ci.yml does.
# Keep the versions and ports of the two in step.
#
#   ./localtest.sh        start everything
#   ./localtest.sh stop   stop and remove everything
#
# Needs docker. The Firestore and Pub/Sub emulators also need gcloud with its `beta`,
# `cloud-firestore-emulator` and `pubsub-emulator` components and a Java 25+ JRE: they are
# skipped when gcloud is missing.

set -u
cd "$(dirname "$0")" || exit 1

CONTAINERS="webda-localstack webda-mongo webda-amqp webda-gcs webda-elasticsearch webda-postgres"
LOGS="${TMPDIR:-/tmp}"
PUBSUB_PID="$LOGS/webda-pubsub-emulator.pid"
FIRESTORE_PID="$LOGS/webda-firestore-emulator.pid"

stop() {
  # shellcheck disable=SC2086
  docker rm -f $CONTAINERS > /dev/null 2>&1
  for pidfile in "$PUBSUB_PID" "$FIRESTORE_PID"; do
    if [ -f "$pidfile" ]; then
      # The emulator is a child of the gcloud wrapper
      pkill -P "$(cat "$pidfile")" 2> /dev/null
      kill "$(cat "$pidfile")" 2> /dev/null
      rm -f "$pidfile"
    fi
  done
}

if [ "${1:-start}" = "stop" ]; then
  stop
  echo "Stopped"
  exit 0
fi

# Start from a clean state: every store is recreated empty
stop

echo "Launching LocalStack"
# Cannot use latest until we get an OSS license
docker run -d --name webda-localstack -p 4566:4566 \
  -e SERVICES="s3,sts,sqs,dynamodb,secretsmanager,logs" localstack/localstack:3.6.0 > /dev/null

echo "Launching MongoDB"
docker run -d --name webda-mongo -p 37017:27017 \
  -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=webda.io mongo > /dev/null

echo "Launching RabbitMQ"
docker run -d --name webda-amqp -p 5672:5672 rabbitmq > /dev/null

echo "Launching the Google Cloud Storage emulator"
docker run -d --name webda-gcs -p 4443:4443 fsouza/fake-gcs-server:1.56.1 \
  -scheme http -backend memory -location US-WEST2 \
  -public-host localhost:4443 -external-url http://localhost:4443 > /dev/null

echo "Launching Elasticsearch"
# Match the @elastic/elasticsearch client major version
docker run -d --name webda-elasticsearch -p 9200:9200 \
  -e discovery.type=single-node -e xpack.security.enabled=false \
  docker.elastic.co/elasticsearch/elasticsearch:9.6.0 > /dev/null

echo "Launching PostgreSQL"
docker run -d --name webda-postgres -p 5432:5432 \
  -v "$(pwd)/packages/postgres/test/sql:/docker-entrypoint-initdb.d" \
  -e POSTGRES_PASSWORD=webda.io -e POSTGRES_DB=webda.io -e POSTGRES_USER=webda.io postgres:19 > /dev/null

if command -v gcloud > /dev/null; then
  echo "Launching the Pub/Sub and Firestore emulators"
  gcloud --quiet beta emulators pubsub start --host-port=127.0.0.1:8085 > "$LOGS/webda-pubsub-emulator.log" 2>&1 &
  echo $! > "$PUBSUB_PID"
  gcloud --quiet emulators firestore start --host-port=127.0.0.1:8289 > "$LOGS/webda-firestore-emulator.log" 2>&1 &
  echo $! > "$FIRESTORE_PID"
  for port in 8085 8289; do
    for _ in $(seq 1 60); do
      curl -s -o /dev/null "http://127.0.0.1:$port" && break
      sleep 2
    done
    curl -s -o /dev/null "http://127.0.0.1:$port" ||
      echo "The emulator on port $port did not start: see $LOGS/webda-pubsub-emulator.log and $LOGS/webda-firestore-emulator.log"
  done
else
  echo "gcloud not found: the Pub/Sub and Firestore emulators are not started, the @webda/gcp tests that use them will fail"
fi

cat << 'MSG'

Services are starting. The test suites find them on their default ports, no environment variable is needed.
The app templates tests (the test:templates script of a package) read:

  export WEBDA_MONGO_URL=mongodb://root:webda.io@localhost:37017
  export PGHOST=localhost PGPORT=5432 PGUSER=webda.io PGPASSWORD=webda.io PGDATABASE=webda.io

Stop everything with: ./localtest.sh stop
MSG
