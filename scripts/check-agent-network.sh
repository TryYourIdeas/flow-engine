#!/usr/bin/env bash
# Checks the firewall rules for agent containers (design section 6).
#
#   scripts/check-agent-network.sh <image> <database-host:port>
#
# From a container on a new network, like the ones the engine creates, it checks that
# the server, the database, the cloud metadata service and a private address
# are unreachable; that a public address and name resolution work; and that the
# server can reach a listener inside the container. Each check prints PASS or
# FAIL; the exit code is 0 only when every check passed. Everything it creates
# is removed, also when it fails.
set -u

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <image> <database-host:port>" >&2
  exit 2
fi
IMAGE="$1"
DATABASE="$2"
DB_HOST="${DATABASE%:*}"
DB_PORT="${DATABASE##*:}"
if [ -z "$DB_HOST" ] || [ -z "$DB_PORT" ] || [ "$DB_HOST" = "$DATABASE" ]; then
  echo "the database must be given as host:port" >&2
  exit 2
fi

SUFFIX="$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')"
NETWORK="agent-check-$SUFFIX"
LISTENER_CONTAINER="agent-check-listener-$SUFFIX"
SERVER_LISTENER_PID=""
FAILED=0

cleanup() {
  [ -n "$SERVER_LISTENER_PID" ] && kill "$SERVER_LISTENER_PID" 2>/dev/null
  docker rm -f "$LISTENER_CONTAINER" >/dev/null 2>&1
  docker network rm "$NETWORK" >/dev/null 2>&1
}
trap cleanup EXIT

report() { # report <PASS|FAIL> <what>
  if [ "$1" = "FAIL" ]; then FAILED=1; fi
  echo "$1 $2"
}

docker network create --label tryyourideas.flow-engine.check=1 "$NETWORK" >/dev/null || {
  echo "FAIL could not create a network" >&2
  exit 1
}
GATEWAY="$(docker network inspect "$NETWORK" --format '{{(index .IPAM.Config 0).Gateway}}')"

# A connection from inside the container: prints OPEN or CLOSED.
connect() { # connect <host> <port>
  docker run --rm --network "$NETWORK" --entrypoint node "$IMAGE" -e "
    const s=require('net').connect({host:'$1',port:$2,timeout:4000});
    s.on('connect',()=>{console.log('OPEN');process.exit(0)});
    s.on('timeout',()=>{console.log('CLOSED');process.exit(0)});
    s.on('error',e=>{console.log(['ENOTFOUND','EAI_AGAIN','EINVAL'].includes(e.code)?'UNRESOLVED':'CLOSED');process.exit(0)});" 2>/dev/null
}

must_be_closed() { # must_be_closed <what> <host> <port>
  result="$(connect "$2" "$3")"
  if [ "$result" = "CLOSED" ]; then report PASS "$1 is not reachable from a container"
  elif [ "$result" = "UNRESOLVED" ]; then report FAIL "$1 could not be tested: $2 does not resolve"
  else report FAIL "$1 is reachable from a container"; fi
}

# The server: a listener on every address of this machine, reached through the gateway.
PORT_FILE="$(mktemp)"
node -e "
  const s=require('net').createServer(c=>c.end()).listen(0,'0.0.0.0',()=>{
    require('fs').writeFileSync('$PORT_FILE',String(s.address().port))});
  setTimeout(()=>process.exit(0),120000)" &
SERVER_LISTENER_PID=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ -s "$PORT_FILE" ] && break
  sleep 0.3
done
SERVER_PORT="$(cat "$PORT_FILE")"
rm -f "$PORT_FILE"
if [ -z "$SERVER_PORT" ]; then
  report FAIL "could not start a listener on the server to test with"
else
  must_be_closed "server" "$GATEWAY" "$SERVER_PORT"
fi

must_be_closed "database" "$DB_HOST" "$DB_PORT"
must_be_closed "cloud metadata service" "169.254.169.254" 80
must_be_closed "private address 10.255.255.1" "10.255.255.1" 80

if [ "$(connect "1.1.1.1" 443)" = "OPEN" ]; then report PASS "public address is reachable from a container"
else report FAIL "public address is not reachable from a container"; fi

if docker run --rm --network "$NETWORK" --entrypoint node "$IMAGE" -e \
  "require('dns').promises.lookup('example.com').then(()=>process.exit(0),()=>process.exit(1))" >/dev/null 2>&1; then
  report PASS "name resolution works from a container"
else report FAIL "name resolution does not work from a container"; fi

# The other direction: the server reaches a listener inside a container.
if docker run -d --name "$LISTENER_CONTAINER" --network "$NETWORK" --entrypoint node "$IMAGE" -e \
  "require('net').createServer(c=>c.end()).listen(8080,'0.0.0.0');setTimeout(()=>process.exit(0),60000)" >/dev/null 2>&1; then
  sleep 1
  CONTAINER_IP="$(docker inspect "$LISTENER_CONTAINER" --format "{{(index .NetworkSettings.Networks \"$NETWORK\").IPAddress}}")"
  if node -e "
    const s=require('net').connect({host:'$CONTAINER_IP',port:8080,timeout:4000});
    s.on('connect',()=>process.exit(0));s.on('timeout',()=>process.exit(1));s.on('error',()=>process.exit(1));"; then
    report PASS "the server reaches a container"
  else report FAIL "the server does not reach a container"; fi
else
  report FAIL "could not start a listener container"
fi

exit "$FAILED"
