import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  formatRunStatusMeta,
  formatStageDuration,
  formatStageStatusMeta,
  WorkflowRecipesPanel,
} from "./components/WorkflowRecipesPanel.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { LifecycleHooksStudio, OBSERVER_HOOK_EVENTS } from "./components/LifecycleHooksStudio.js";

describe("WorkflowRecipesPanel & LifecycleHooksStudio run_recipe UI", () => {
  it("formats stage durations and status badges cleanly", () => {
    expect(formatStageDuration(null, null)).toBe("—");
    expect(formatStageDuration(1_000, 1_450)).toBe("450ms");
    expect(formatStageDuration(1_000, 13_500)).toBe("12.5s");
    expect(formatStageDuration(1_000, 126_000)).toBe("2m 5s");

    expect(formatRunStatusMeta("waiting_gate").label).toBe("待门禁审批");
    expect(formatStageStatusMeta("waiting_gate").label).toBe("等待审批");
    expect(formatStageStatusMeta("completed").label).toBe("已完成");
  });

  it("renders WorkflowRecipesPanel SSR shell cleanly", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(WorkflowRecipesPanel, {
          hubUrl: "http://127.0.0.1:8787",
          bots: [],
        }),
      ),
    );
    expect(html).toContain("workflow-recipes-panel");
    expect(html).toContain("自动化配方 (Workflow Recipes)");
    expect(html).toContain("recipe-new-btn");
  });

  it("renders run_recipe observer hooks cleanly in LifecycleHooksStudio", () => {
    expect(OBSERVER_HOOK_EVENTS).toContain("anomaly_detected");
    expect(OBSERVER_HOOK_EVENTS).toContain("budget_threshold_reached");

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(LifecycleHooksStudio, {
          hubUrl: "http://127.0.0.1:8787",
          hooks: [
            {
              id: "hook-recipe-obs",
              name: "Auto Triage",
              kind: "observer",
              handlerType: "run_recipe",
              events: ["anomaly_detected"],
              recipeConfig: {
                recipeSlug: "incident-triage-playbook",
                cooldownMs: 60_000,
              },
              timeoutMs: 2_000,
              failPolicy: "fail_open",
              enabled: true,
              priority: 0,
            },
          ],
          runs: [],
          loading: false,
          onRefresh: () => {},
          onHooksMutated: () => {},
        }),
      ),
    );
    expect(html).toContain("run_recipe");
    expect(html).toContain("incident-triage-playbook");
    expect(html).toContain("60000ms");
  });
});
