import { defineRailway, github, project, service } from "railway/iac";

export default defineRailway(() => {
  const panel = service("nexuslite-panel", {
    source: github("Samkelo119/nexuslite-updates", {
      rootDirectory: "panel-website",
    }),
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
    },
    start: "pnpm start",
    preDeploy: "pnpm db:migrate",
    healthcheck: "/healthz",
    env: {
      NODE_ENV: "production",
      RUN_MIGRATIONS_ON_START: "false",
    },
  });

  return project("nexuslite-panel", {
    resources: [panel],
  });
});
