# zvm-mozaic

A shared 1000 x 1000 canvas on the ZVM, in the spirit of r/place. Anyone can
paint any pixel any colour for 0.0001 ZNN. A later paint covers an earlier one,
nobody owns a pixel, and there is no cooldown.

Both are verified on the explorer. The owner can withdraw, clear the canvas
and transfer ownership, and nothing else.

- `contracts/`: the canvas and the router
- `src/`: the page, a static bundle
- `scripts/`: the CLI, the deploy, the contract tests and the browser check
- `deployments/`: the record a deploy writes, `zvm.json`, bundled at build
  time; kept out of git, as every devnet deploys its own

The page compiles `@zvm/web` from the [zvm-core](https://github.com/Zenoglyphs-VM/zvm-core)
submodule, so clone with `--recurse-submodules`.

```sh
npm install
cp .env.example .env
npm run contract:build
npm run test:contract
npm run dev        # http://localhost:47700/zvm-mozaic/
npm run verify     # paints for real on chain 69, in headless Chrome
```

No node is built in. `VITE_ZVM_NODE` names the node the page reads (the build
stops without it), `VITE_ZVM_PRESETS` adds more to its picker, and the scripts
read `ZVM_RPC` and `ANVIL_RPC`; `.env.example` has
a local [zvm-devnet](https://github.com/Zenoglyphs-VM/zvm-devnet)'s.

## Deploy

The `main` branch is the GitHub Pages publication branch. Select GitHub
Actions as the Pages source and configure the organisation's `ZVM_NODE` and
`ZVM_GATEWAY` Actions variables. Add `public/CNAME` to serve from a domain's
root.

A push to a `ci/pages-*` branch builds and packages a preview using
`.env.example`. The workflow run contains the Pages artifact. The build checks
the project path and the 404 fallback. Publication from `main` takes the
artifact named by that run's successful build and uses the `github-pages`
environment.

MIT licence. The full guide, with how it works and why: [docs/GUIDE.md](docs/GUIDE.md).
