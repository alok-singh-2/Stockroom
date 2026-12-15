# Stockroom
Centralized Stock Control System for Greenkettle Pharmacy Group
## Local Development

Start PostgreSQL and Redis:

```bash
docker compose up -d
```

PostgreSQL uses host port 5432 by default.

If port 5432 is already in use, use another port in PowerShell:

```powershell
$env:POSTGRES_HOST_PORT="5433"
docker compose up -d
```

To use the default port again:

```powershell
Remove-Item Env:POSTGRES_HOST_PORT
docker compose up -d
```
