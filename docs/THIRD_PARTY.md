# Third-party notices

The Atlas Explorer HTML file embeds the following third-party materials so the page can open offline.

## elkjs

- Project: https://github.com/kieler/elkjs
- Version embedded: 0.12.2
- License: Eclipse Public License 2.0. The upstream package is dual-licensed EPL-2.0 OR GPL-3.0-or-later; RepoAtlas distributes the embedded copy under EPL-2.0.
- License text: `docs/licenses/EPL-2.0.txt`
- Use: layered graph layout, orthogonal edge routing, partition bands, and compound nodes
- Corresponding source: https://github.com/kieler/elkjs/releases/tag/0.12.2
- Written offer: for three years after a generated explorer HTML file is distributed, the distributor of that file will provide the corresponding elkjs source on request.
- Why not an MIT layout engine: dagre and d3-dag are MIT-licensed, but they do not provide comparable orthogonal routing, layer partitions, and compound-node layout. The explorer therefore keeps elkjs and includes this notice in the repository, in `NOTICE.md`, and in every generated HTML file.

## Inter

- Project: https://github.com/rsms/inter
- License: SIL Open Font License 1.1
- Use: UI type, subset and embedded as WOFF2

## JetBrains Mono

- Project: https://github.com/JetBrains/JetBrainsMono
- License: SIL Open Font License 1.1
- Use: evidence and identifier type, subset and embedded as WOFF2

## Simple Icons

- Project: https://github.com/simple-icons/simple-icons
- License: CC0 1.0
- Use: technology marks for languages, datastores, queues, and infrastructure

gRPC and Pub/Sub marks in the explorer are original fallbacks drawn for RepoAtlas because those brands are not in Simple Icons.
