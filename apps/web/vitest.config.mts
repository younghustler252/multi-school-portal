import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/*
| Web unit tests. Same layout as the API: tests live in apps/web/tests/<area>/*.test.ts and import the
| runner explicitly (no globals). The "@" alias mirrors tsconfig.json so tests import code like the app does.
| The default environment is plain Node; a test that needs the DOM opts in with  // @vitest-environment jsdom
| tests/setup/react-resolution.ts and the react aliases make every package the tests load (Testing Library, TanStack Query) use the same React as the app (apps/web/node_modules).
*/
export default defineConfig({
	resolve: {
		alias: {
			"@": fileURLToPath(new URL("./src", import.meta.url)),
			react: fileURLToPath(new URL("./node_modules/react", import.meta.url)),
			"react-dom": fileURLToPath(new URL("./node_modules/react-dom", import.meta.url)),
		},
	},
	test: {
		environment: "node",
		server: { deps: { inline: [/react-hook-form/, /@hookform/, /@tanstack\/react-query/, /@base-ui/, /@floating-ui\/react/, /@radix-ui/, /lucide-react/, /sonner/] } },
		setupFiles: ["tests/setup/react-resolution.ts"],
		include: ["tests/**/*.test.{ts,tsx}"],
		restoreMocks: true,
		unstubEnvs: true,
		unstubGlobals: true,
	},
});
