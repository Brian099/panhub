# Third-party components

PanHub's own integration code is authored for this repository. The following bundled components are third-party works and remain subject to their original authors' terms; no additional license is asserted over them by this repository.

## Cloud-drive adapter bundles

`panhub/app/server/providers/*.mjs` and `vendor-quark/quark-drive.cjs` are server-side bundles copied from fnOS third-party application packages to preserve compatibility with the existing provider implementations. Their original authors and rights holders are the publishers of those packages.

- alipan adapter (from the fnOS Alibaba Cloud Drive app bundle)
- cloud189 adapter (from the fnOS Tianyi Cloud Drive app bundle)
- pan115 adapter (from the fnOS 115 Drive app bundle)
- pan123 adapter (from the fnOS 123 Cloud Drive app bundle)
- ucpan adapter (from the fnOS UC Drive app bundle)
- quark adapter (from the fnOS Quark Drive app bundle, including `vendor-quark/quark-drive.cjs`)

These components are included for interoperability and personal use. They are not official cloud-provider SDKs or open APIs. No warranty is made about upstream availability or fitness for redistribution; anyone reusing them should verify the original package terms and service terms.

## fnOS Web App SDK

`panhub/app/public/vendor/trim-web-app.js` is the browser build of `@trimjs/web-app` version 0.7.0 from the official npm package `@trimjs/web-app` (published by its respective authors; README states MIT). It is vendored unmodified so the app can call fnOS file authorization APIs while running offline.

## QR code renderer

`panhub/app/public/vendor/qrcode.js` is the QR code rendering library used by the original adapter user interface. Copyright belongs to its original authors.

## Platform

FnOS packaging metadata and brand names are property of their respective owners. PanHub is not affiliated with any cloud-drive provider or with the authors of the third-party adapter packages.
