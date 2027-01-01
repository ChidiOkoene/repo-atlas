# Supported stacks

Extraction is static. Confidence is about how reliably RepoAtlas recovers the architecture from files on disk, not runtime traffic.

| Stack | What is detected | Confidence |
| --- | --- | --- |
| Node / TypeScript / JavaScript | `package.json`, HTTP clients, Prisma, queue publish/subscribe | High for manifests and literal URLs; medium for env-based URLs |
| Python | `pyproject.toml`, `requirements.txt`, FastAPI/HTTPX/requests, dbt | High for manifests; medium for ORM/session reads |
| Go | `go.mod`, `http.Get` / `http.NewRequest`, gRPC clients | High for manifests and generated gRPC clients |
| Java / Kotlin | `pom.xml`, Gradle, `.csproj` / `.sln` | High for discovery; medium for call extraction |
| Docker Compose | services, `depends_on`, images, env URLs, published ports, override files | High |
| Kubernetes | Deployments/StatefulSets in `k8s`, `kubernetes`, `manifests`, `deploy`, and names such as `kubernetes-manifests` | High for workloads and env `host:port` |
| PostgreSQL / MySQL / Redis / Mongo | Compose/K8s images, `DATABASE_URL`, Prisma provider | High when the image or URL scheme is present |
| Kafka / queues | Kafka client libraries, literal topic names, Compose Kafka images | Medium; variable topic names still create a `kafka` queue |
| dbt | `dbt_project.yml`, model SQL reads/writes | High for project discovery; warehouse kind needs `profiles.yml` |
| Next.js + Prisma | App manifest, Prisma schema provider, `DATABASE_URL` | High for the app-to-database edge |
| FastAPI + Postgres | Backend/frontend packages, Compose Postgres, localhost ports published by Compose | High for backend-to-Postgres; medium for frontend-to-backend through `localhost` |
| Airflow | Directories of DAG modules (`from airflow`, `DAG(`, `@dag`) | Medium for project discovery; task-to-task edges are not fully modeled |
| Terraform | Common datastore and queue resources | Medium; unusual resource types can warn |
| OpenAPI / Protobuf / GraphQL | Contract files and generated clients | High for declared contracts |

Public benchmark coverage lives in [`bench/`](../bench/README.md).
