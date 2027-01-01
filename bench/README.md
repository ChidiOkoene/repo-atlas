# Public benchmark

This harness clones a pinned set of public repositories, runs RepoAtlas, and scores the graph against small hand-written expected files.

```bash
npm ci
npm run build
npm run bench
```

Use already-cloned trees:

```bash
BENCH_SRC=/path/to/clones npm run bench -- --skip-clone
```

The weekly/manual GitHub workflow is [`.github/workflows/bench.yml`](../.github/workflows/bench.yml). It is not part of pull-request CI.

| Id | Repository | SHA | License |
| --- | --- | --- | --- |
| microservices-demo | GoogleCloudPlatform/microservices-demo | `097f332bca595d1fa12c1550cf993467bbf5dab3` | Apache-2.0 |
| jaffle-shop | dbt-labs/jaffle_shop | `fd7bfacae4f497ff044a6a0275268676bf1b64c3` | Apache-2.0 |
| nextjs-prisma | prisma/prisma-examples (`orm/nextjs`) | `a39404ce1913bd81f99e1629f561343487743aeb` | Apache-2.0 |
| fastapi-postgres | fastapi/full-stack-fastapi-template | `72214c573fb2cdf3d234382ca0a0890c00b8234c` | MIT |
| voting-app | dockersamples/example-voting-app | `63e9150ca17af4ed05880d4245e486481f73fcb4` | Apache-2.0 |
| kafka-python | confluentinc/examples (`clients/cloud/python`) | `f4b01c1cef0f2cbb455df59d2ebecb652304c249` | Apache-2.0 |
| airflow-examples | apache/airflow (`example_dags`) | `26af52db1b5832d425656e12b77755f21f3858b3` | Apache-2.0 |

Each expected file lists services, datastores or queues, and key edges. The runner prints precision and recall per category.
