#!/bin/sh
# Runs once, when the database is created. The API's login (voko_api) can only read and write rows;
# the migrations run as voko_owner. The superuser connects only through the socket here (backups).
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
	-v db="$POSTGRES_DB" -v owner_password="$DB_OWNER_PASSWORD" -v api_password="$DB_API_PASSWORD" <<'SQL'
CREATE ROLE voko_owner LOGIN PASSWORD :'owner_password';
CREATE ROLE voko_api LOGIN PASSWORD :'api_password';
GRANT CREATE ON DATABASE :"db" TO voko_owner;
GRANT CREATE ON SCHEMA public TO voko_owner;
ALTER DEFAULT PRIVILEGES FOR ROLE voko_owner IN SCHEMA public
	GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO voko_api;
SQL
sed -i "1i host all $POSTGRES_USER all reject" "$PGDATA/pg_hba.conf"
