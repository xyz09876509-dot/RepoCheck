import { defineConfig } from "@playwright/test";

const apiUrl = "http://127.0.0.1:8787";
const dashboardUrl = "http://127.0.0.1:5173";

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "**/*.pw.ts",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI ? "line" : "list",
  timeout: 30_000,
  use: {
    baseURL: dashboardUrl,
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure"
  },
  projects: [
    { name: "desktop-1366", use: { viewport: { width: 1366, height: 768 } } },
    { name: "desktop-1920", use: { viewport: { width: 1920, height: 1080 } } },
    { name: "mobile-375", use: { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true } },
    { name: "mobile-390", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    { name: "tablet-768", use: { viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true }
    }
  ],
  webServer: [
    {
      command: "npm run dev --workspace=@repocheck/api",
      port: 8787,
      env: { PORT: "8787" },
      reuseExistingServer: !process.env.CI,
      timeout: 60_000
    },
    {
      command: "npm run dev --workspace=@repocheck/web",
      url: `${dashboardUrl}/`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000
    }
  ]
});
