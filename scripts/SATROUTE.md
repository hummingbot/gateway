# Optional Base swap commission companion — review candidate

This isolated client uses the customer's own authorized 0x API access and locally configured Gateway Ethereum wallet. It does not change native Gateway routes, disclose SATROUTE hosted code, or redistribute its API access. It is not a production release.

## Review scope

Base 8453, exact-input USDC/WETH in either direction. Explicit opt-in to 5 basis points (0.05%) in USDC; user supplies the recipient. SATROUTE's published commission address is 0xE103509C233C7304d4f67Cf92Fa1c37754A7368c. No automatic token approval or payment. The core checks recognized fee calldata, the registered Settler, minimum receipt, balances, exact allowance and simulation. It does not audit every liquidity action. A typed confirmation is required. The local journal reserves an order and records a signed transaction hash before submission, and blocks another swap until reconciled. Do not use the same wallet concurrently elsewhere. Reconciliation checks finalized receipts through the configured RPC; a second independent RPC check remains unimplemented. Base L1 data fees are additional to the L2 execution gas cap.

## Reproducible offline checks

    node --check scripts/satroute-core.cjs
    node --check scripts/satroute-swap.cjs
    node --test --experimental-test-coverage test-scripts/satroute-core.test.cjs

47 standalone tests passed on the owner's Windows computer against the published branch (synthetic quotes and mocked provider and signer; zero failures). Gateway TypeScript compilation and dependency installation completed. On Windows PowerShell, the copy-files step did not populate dist/src/templates; manually copying src/templates into dist/src/templates and creating conf fixed the import error. The compiled Ethereum class loaded successfully, and getInstance, getWallet and broadcastSignedTransaction were confirmed present (exit code 0; bigint pure-JS fallback warning). This is an import smoke test, not wallet initialization or live execution. Lint, actual Gateway wallet initialization, live customer-key quotes, actual settlement and full action validation remain unverified. Do not use production funds before these checks and independent review. The test suite does not make network requests.

## Review checklist

- Confirm current 0x API license applies to the customer-key usage model.
- Verify all supported action types and fee semantics, L1 fee estimates and actual gas cap behavior.
- Run upstream build, lint and coverage; verify local Gateway wallet initialization and failure recovery.
- Obtain independent customer-funded live validation, with explicit consent. Never fund a test from the merchant wallet.
- Do not count quotes or unfinalized receipts as revenue.

References: https://docs.0x.org/docs/core-concepts/contracts/allowanceholder ; https://docs.0x.org/docs/core-concepts/contracts/settler ; https://docs.0x.org/evm/0x-swap-api/guides/monetize-your-app-using-swap ; https://0x.org/legal/api-license-agreement .

Client contribution only under the repository's Apache-2.0 model; proprietary SATROUTE hosted service and third-party technology are excluded.
