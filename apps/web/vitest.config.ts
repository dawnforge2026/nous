import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Ensure React 19 loads its development bundle (exposing `React.act`) even when
// the host shell or container exports `NODE_ENV=production`.
if (process.env.NODE_ENV === "production") {
  process.env.NODE_ENV = "test";
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    conditions: ["development", "browser"],
  },
  test: {
    env: {
      NODE_ENV: "test",
    },
  },
});
