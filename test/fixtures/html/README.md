Components that a browser renders as well as GPUI, so they use HTML's own elements and attributes (`id`, `type`,
`checked`) that GPUI's element types do not declare. `tsconfig.json` leaves this folder out of type checking for that
reason; the tests that mount them check what each one renders.
