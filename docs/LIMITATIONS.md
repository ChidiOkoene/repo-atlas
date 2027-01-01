# Limitations

RepoAtlas reads source and config. It does not compile, run, or trace the scanned services.

- Dynamic clients, reflection, and URLs built only at runtime can hide edges.
- `localhost` URLs resolve to another service only when exactly one Compose/Kubernetes service publishes that port.
- dbt warehouse type stays `unknown` when the repository has no `profiles.yml` or adapter field.
- Airflow DAG discovery marks the project as a service. It does not yet reconstruct the full task graph or operator-to-datastore map.
- Kafka clients that take the topic from CLI flags still produce a generic `kafka` queue, not the runtime topic name.
- Kubernetes `Service` objects publish ports; they do not create extra application nodes. Unusual service names can still need an alias.
- Generated code, vendored trees, and very large files are skipped or bounded by `maxFileBytes`.
- Test files are downweighted by default.
- The HTML explorer is a static file. It does not call a backend.
- First-run writes `.repo-atlas/` inside the scanned directory. Add that folder to `.gitignore` if you do not want it committed.

The public benchmark in `bench/` reports precision and recall against hand-written expected services, datastores, and key edges. Scores below 100% are expected on heuristic extraction.
