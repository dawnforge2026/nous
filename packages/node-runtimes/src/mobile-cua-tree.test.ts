import { describe, expect, it } from "vitest";
import { MOBILE_CUA_PASSWORD_REDACTED } from "@nous/protocol";
import {
  applyMobileCuaSnapshotFilter,
  computeMobileCuaTreeDiff,
  findMobileCuaElements,
  parseAndroidUiAutomatorXml,
  parseIosWdaOrIdbTree,
} from "./mobile-cua-tree.js";

const SAMPLE_ANDROID_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" class="android.widget.FrameLayout" clickable="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Sign In &amp; Continue" resource-id="com.example:id/btn_signin" content-desc="Sign in button" class="android.widget.Button" clickable="true" enabled="true" bounds="[40,200][1040,320]" />
    <node index="1" text="hunter2-secret-pass" resource-id="com.example:id/input_pass" content-desc="Secret field" class="android.widget.EditText" password="true" clickable="true" enabled="true" focused="true" bounds="[40,360][1040,480]" />
    <node index="2" text="Welcome Banner" class="android.widget.TextView" clickable="false" enabled="true" bounds="[40,80][600,140]" />
  </node>
</hierarchy>`;

const SAMPLE_IOS_WDA_XML = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT>
  <XCUIElementTypeApplication type="XCUIElementTypeApplication" name="DemoApp" enabled="true" x="0" y="0" width="390" height="844">
    <XCUIElementTypeTextField type="XCUIElementTypeTextField" name="email_field" label="Email" value="user@example.com" enabled="true" x="20" y="100" width="350" height="44" />
    <XCUIElementTypeSecureTextField type="XCUIElementTypeSecureTextField" name="pass_field" label="Password" value="top-secret-ios-pwd" enabled="true" x="20" y="160" width="350" height="44" />
    <XCUIElementTypeButton type="XCUIElementTypeButton" name="submit_btn" label="Submit" enabled="true" x="20" y="220" width="350" height="48" />
  </XCUIElementTypeApplication>
</AppiumAUT>`;

describe("Unified Mobile Accessibility Tree (@mN refs, Password Redaction, Diff & Filter)", () => {
  it("parses Android UIAutomator XML, decodes entities, assigns @mN refs, and scrubs passwords", () => {
    const interactive = parseAndroidUiAutomatorXml(SAMPLE_ANDROID_XML, { interactiveOnly: true });
    expect(interactive.redactedPasswordCount).toBe(1);
    expect(interactive.nodeCount).toBe(2);
    expect(interactive.tree[0]).toMatchObject({
      ref: "@m1",
      role: "button",
      resourceId: "com.example:id/btn_signin",
      text: "Sign In & Continue",
      contentDesc: "Sign in button",
      bounds: { x: 40, y: 200, width: 1000, height: 120 },
    });
    expect(interactive.tree[1]).toMatchObject({
      ref: "@m2",
      role: "text_field",
      resourceId: "com.example:id/input_pass",
      text: MOBILE_CUA_PASSWORD_REDACTED,
      isPassword: true,
      focused: true,
    });
    expect(JSON.stringify(interactive.tree)).not.toContain("hunter2-secret-pass");

    const allNodes = parseAndroidUiAutomatorXml(SAMPLE_ANDROID_XML, { interactiveOnly: false });
    expect(allNodes.nodeCount).toBe(3);
    expect(allNodes.tree.some((n) => n.text === "Welcome Banner")).toBe(true);
  });

  it("parses iOS WDA XML and idb JSON trees and scrubs XCUIElementTypeSecureTextField", () => {
    const fromXml = parseIosWdaOrIdbTree(SAMPLE_IOS_WDA_XML, { interactiveOnly: true });
    expect(fromXml.redactedPasswordCount).toBe(1);
    expect(fromXml.tree.map((n) => [n.ref, n.role, n.accessibilityId, n.text])).toEqual([
      ["@m1", "text_field", "email_field", "user@example.com"],
      ["@m2", "secure_text_field", "pass_field", MOBILE_CUA_PASSWORD_REDACTED],
      ["@m3", "button", "submit_btn", "Submit"],
    ]);
    expect(JSON.stringify(fromXml.tree)).not.toContain("top-secret-ios-pwd");

    const fromIdbJson = parseIosWdaOrIdbTree([
      {
        type: "XCUIElementTypeSecureTextField",
        AXUniqueId: "pin_input",
        AXValue: "987654",
        frame: { x: 10, y: 20, width: 200, height: 40 },
        enabled: true,
      },
      {
        type: "XCUIElementTypeButton",
        AXUniqueId: "go_btn",
        AXLabel: "Go",
        frame: { x: 10, y: 80, width: 100, height: 40 },
        enabled: true,
      },
    ]);
    expect(fromIdbJson.redactedPasswordCount).toBe(1);
    expect(fromIdbJson.tree[0]).toMatchObject({
      ref: "@m1",
      role: "secure_text_field",
      isPassword: true,
      text: MOBILE_CUA_PASSWORD_REDACTED,
    });
    expect(JSON.stringify(fromIdbJson.tree)).not.toContain("987654");
  });

  it("computes incremental treeDiff, applies post-redaction filters, and finds semantic matches", () => {
    const before = parseIosWdaOrIdbTree(SAMPLE_IOS_WDA_XML, { interactiveOnly: true });
    const afterXml = SAMPLE_IOS_WDA_XML.replace("user@example.com", "updated@example.com").replace(
      "</XCUIElementTypeApplication>",
      `<XCUIElementTypeButton type="XCUIElementTypeButton" name="help_btn" label="Need Help?" enabled="true" x="20" y="280" width="120" height="40" /></XCUIElementTypeApplication>`,
    );
    const after = parseIosWdaOrIdbTree(afterXml, { interactiveOnly: true });

    const diff = computeMobileCuaTreeDiff("msnap_1", before.tree, after.tree);
    expect(diff.baseSnapshotId).toBe("msnap_1");
    expect(diff.changed).toEqual([{ ref: "@m1", fields: { text: "updated@example.com" } }]);
    expect(diff.added.map((n) => n.accessibilityId)).toEqual(["help_btn"]);
    expect(diff.removedRefs).toEqual([]);

    const filtered = applyMobileCuaSnapshotFilter(after.tree, {
      role: "button",
      textContains: "help",
      maxNodes: 5,
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.accessibilityId).toBe("help_btn");

    const found = findMobileCuaElements(after.tree, { accessibilityId: "submit_btn" });
    expect(found).toHaveLength(1);
    expect(found[0]?.ref).toBe("@m3");
  });
});
