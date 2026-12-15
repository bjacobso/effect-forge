# @effect-forge/forma

First-class [Forma](https://github.com/benjacobson/forma-lang) language support for `effect-forge`, built on `@forma-language/forma`.

## Features

- **Templates (`Template.ts`)**: Built-in `forma-starter` and `forma-forms` repository templates with `forma.json`, idiomatic `.lisp` programs, `AGENTS.md`, and `.forge/workflows/forma.yml`.
- **In-Process Engine (`Engine.ts`)**: 100% Cloudflare Workers + Node compatible Forma typechecker, effect-contract extractor, macro expander, evaluator, interactive form extractor, and semantic differ (`diffFormaProjects`).
- **CI Step Runner (`StepRunner.ts`)**: In-isolate `uses: forma/check` handler for `@effect-forge/actions`.
- **Inline IDE & Live Preview (`UiRoutes.ts`)**: Browser-based Forma IDE, live `/forma/eval` endpoint, and interactive form preview / semantic PR diff view.
