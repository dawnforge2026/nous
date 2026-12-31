import { describe, expect, it } from "vitest";
import { MOBILE_CUA_PASSWORD_REDACTED } from "@nous/protocol";
import {
  applyMobileCuaSnapshotFilter,
  computeMobileCuaTreeDiff,
  extractIosLogicalScreenSizeFromTree,
  findMobileCuaElements,
  parseAndroidUiAutomatorXml,
  parseHarmonyUitestLayoutJson,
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

  it("parses HarmonyOS uitest dumpLayout JSON, normalizes @mN refs, parses [x1,y1][x2,y2] bounds, redacts passwords, and supports diff & filter", () => {
    const sampleHarmonyLayout = {
      attributes: {
        type: "root",
        bundleName: "com.example.hmos",
        bounds: "[0,0][1260,2720]",
        clickable: "false",
        enabled: "true",
      },
      children: [
        {
          attributes: {
            id: "header_title",
            type: "Text",
            text: "Harmony Demo",
            bounds: "[40,100][600,180]",
            clickable: "false",
            enabled: "true",
          },
          children: [],
        },
        {
          attributes: {
            id: "input_username",
            accessibilityId: "a11y_user",
            type: "TextInput",
            text: "alice",
            description: "Username input",
            bounds: "[60,240][1200,360]",
            clickable: "true",
            enabled: "true",
            focused: "false",
          },
          children: [],
        },
        {
          attributes: {
            id: "input_pwd",
            type: "TextInput",
            text: "harmony-super-secret",
            description: "Account password",
            password: "true",
            bounds: "[60,400][1200,520]",
            clickable: "true",
            enabled: "true",
            focused: "true",
          },
          children: [],
        },
        {
          attributes: {
            id: "pin_code_field",
            type: "TextInput",
            text: "654321",
            hint: "Enter passcode",
            bounds: "[60,560][1200,680]",
            clickable: "true",
            enabled: "true",
          },
          children: [],
        },
        {
          attributes: {
            id: "btn_login",
            type: "Button",
            text: "Sign In",
            description: "Confirm sign in",
            bounds: "[60,720][1200,860]",
            clickable: "true",
            scrollable: "false",
            enabled: "true",
            selected: "false",
            checked: "false",
          },
          children: [],
        },
      ],
    };

    const parsed = parseHarmonyUitestLayoutJson(JSON.stringify(sampleHarmonyLayout), {
      interactiveOnly: true,
    });
    expect(parsed.redactedPasswordCount).toBe(2);
    expect(parsed.nodeCount).toBe(4);
    expect(parsed.tree[0]).toMatchObject({
      ref: "@m1",
      role: "text_field",
      resourceId: "input_username",
      accessibilityId: "a11y_user",
      text: "alice",
      contentDesc: "Username input",
      bounds: { x: 60, y: 240, width: 1140, height: 120 },
      clickable: true,
      editable: true,
    });
    expect(parsed.tree[1]).toMatchObject({
      ref: "@m2",
      role: "secure_text_field",
      resourceId: "input_pwd",
      text: MOBILE_CUA_PASSWORD_REDACTED,
      isPassword: true,
      focused: true,
    });
    expect(parsed.tree[2]).toMatchObject({
      ref: "@m3",
      role: "secure_text_field",
      resourceId: "pin_code_field",
      text: MOBILE_CUA_PASSWORD_REDACTED,
      isPassword: true,
    });
    expect(parsed.tree[3]).toMatchObject({
      ref: "@m4",
      role: "button",
      resourceId: "btn_login",
      text: "Sign In",
      contentDesc: "Confirm sign in",
      bounds: { x: 60, y: 720, width: 1140, height: 140 },
    });
    expect(JSON.stringify(parsed.tree)).not.toContain("harmony-super-secret");
    expect(JSON.stringify(parsed.tree)).not.toContain("654321");

    const allNodes = parseHarmonyUitestLayoutJson(sampleHarmonyLayout, { interactiveOnly: false });
    expect(allNodes.nodeCount).toBe(5);
    expect(allNodes.tree.some((n) => n.text === "Harmony Demo")).toBe(true);

    // Delta diff & post-redaction filter
    const updatedLayout = structuredClone(sampleHarmonyLayout);
    updatedLayout.children[1]!.attributes.text = "bob";
    const after = parseHarmonyUitestLayoutJson(updatedLayout, { interactiveOnly: true });
    const diff = computeMobileCuaTreeDiff("msnap_h1", parsed.tree, after.tree);
    expect(diff.changed).toEqual([{ ref: "@m1", fields: { text: "bob" } }]);

    const filtered = applyMobileCuaSnapshotFilter(after.tree, {
      role: "button",
      textContains: "sign in",
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.resourceId).toBe("btn_login");
  });

  it("maps iOS SwiftUI Menu pop_up_button as interactive/clickable under interactiveOnly and extracts logical screen size from idb/WDA trees", () => {
    const idbPayload = [
      {
        type: "Application",
        role: "AXApplication",
        AXLabel: "DemoApp",
        frame: { x: 0, y: 0, width: 402, height: 874 },
        enabled: true,
      },
      {
        type: "PopUpButton",
        role: "AXPopUpButton",
        AXUniqueId: "session_menu",
        AXLabel: "More Options",
        frame: { x: 340, y: 56, width: 44, height: 44 },
        enabled: true,
      },
      {
        role: "pop_up_button",
        AXLabel: "Filter Menu",
        frame: { x: 280, y: 56, width: 44, height: 44 },
        enabled: true,
      },
      {
        type: "StaticText",
        AXLabel: "Header Label",
        frame: { x: 20, y: 60, width: 180, height: 24 },
        enabled: true,
      },
    ];

    const parsed = parseIosWdaOrIdbTree(idbPayload, { interactiveOnly: true });
    expect(parsed.nodeCount).toBe(2);
    expect(parsed.tree[0]).toMatchObject({
      ref: "@m1",
      role: "pop_up_button",
      accessibilityId: "session_menu",
      text: "More Options",
      bounds: { x: 340, y: 56, width: 44, height: 44 },
      clickable: true,
      interactive: true,
    });
    expect(parsed.tree[1]).toMatchObject({
      ref: "@m2",
      role: "pop_up_button",
      text: "Filter Menu",
      clickable: true,
      interactive: true,
    });

    const xmlMenu = parseIosWdaOrIdbTree(
      `<XCUIElementTypeApplication type="XCUIElementTypeApplication" width="402" height="874"><XCUIElementTypePopUpButton type="XCUIElementTypePopUpButton" name="nav_menu" label="Menu" x="340" y="56" width="44" height="44" enabled="true" /></XCUIElementTypeApplication>`,
      { interactiveOnly: true },
    );
    expect(xmlMenu.tree).toHaveLength(1);
    expect(xmlMenu.tree[0]).toMatchObject({
      ref: "@m1",
      role: "pop_up_button",
      accessibilityId: "nav_menu",
      clickable: true,
      interactive: true,
    });

    expect(extractIosLogicalScreenSizeFromTree(idbPayload)).toEqual({ width: 402, height: 874 });
    expect(
      extractIosLogicalScreenSizeFromTree([
        { type: "Application", AXFrame: "{{0, 0}, {393, 852}}" },
      ]),
    ).toEqual({ width: 393, height: 852 });
    expect(
      extractIosLogicalScreenSizeFromTree(
        `<XCUIElementTypeApplication type="XCUIElementTypeApplication" x="0" y="0" width="402" height="874" />`,
      ),
    ).toEqual({ width: 402, height: 874 });
    expect(
      extractIosLogicalScreenSizeFromTree([
        { type: "Window", frame: { x: 0, y: 0, width: 440, height: 956 } },
      ]),
    ).toEqual({ width: 440, height: 956 });
  });

  it("computes minimal semantic treeDiff when a banner is inserted at index 0 (no cascading @mN shifts)", () => {
    const beforeXml = `<hierarchy>
      <node text="Search" resource-id="com.demo:id/btn_search" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,100][300,200]" />
      <node text="Delete" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,240][300,320]" />
      <node text="Delete" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,360][300,440]" />
      <node text="Row Alpha" resource-id="com.demo:id/list_row" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,480][900,560]" />
      <node text="Row Beta" resource-id="com.demo:id/list_row" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,580][900,660]" />
      <node text="" content-desc="" class="android.widget.ImageButton" clickable="true" enabled="true" bounds="[920,2200][1040,2320]" />
    </hierarchy>`;
    const afterWithBannerXml = `<hierarchy>
      <node text="New Update Available" class="android.widget.Button" clickable="true" enabled="true" bounds="[0,0][1080,80]" />
      <node text="Search" resource-id="com.demo:id/btn_search" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,100][300,200]" />
      <node text="Delete" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,240][300,320]" />
      <node text="Delete" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,360][300,440]" />
      <node text="Row Alpha" resource-id="com.demo:id/list_row" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,480][900,560]" />
      <node text="Row Beta" resource-id="com.demo:id/list_row" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,580][900,660]" />
      <node text="" content-desc="" class="android.widget.ImageButton" clickable="true" enabled="true" bounds="[920,2200][1040,2320]" />
    </hierarchy>`;

    const before = parseAndroidUiAutomatorXml(beforeXml, { interactiveOnly: true });
    const after = parseAndroidUiAutomatorXml(afterWithBannerXml, { interactiveOnly: true });

    // Every pre-existing node shifted ref (@m1 -> @m2, ..., @m6 -> @m7)
    expect(before.tree.map((n) => n.ref)).toEqual(["@m1", "@m2", "@m3", "@m4", "@m5", "@m6"]);
    expect(after.tree.map((n) => n.ref)).toEqual(["@m1", "@m2", "@m3", "@m4", "@m5", "@m6", "@m7"]);

    const diff = computeMobileCuaTreeDiff("msnap_before", before.tree, after.tree);
    expect(diff.added).toHaveLength(1);
    expect(diff.added[0]).toMatchObject({ ref: "@m1", text: "New Update Available" });
    expect(diff.removedRefs).toEqual([]);
    expect(diff.changed).toEqual([]);

    // Now also edit one sibling's text while the banner is still at index 0 -> only that single node changes
    const afterBannerAndEditXml = afterWithBannerXml.replace("Row Beta", "Row Beta (Edited)");
    const afterEdit = parseAndroidUiAutomatorXml(afterBannerAndEditXml, { interactiveOnly: true });
    const diff2 = computeMobileCuaTreeDiff("msnap_before", before.tree, afterEdit.tree);
    expect(diff2.added.map((n) => n.text)).toEqual(["New Update Available"]);
    expect(diff2.removedRefs).toEqual([]);
    expect(diff2.changed).toEqual([{ ref: "@m6", fields: { text: "Row Beta (Edited)" } }]);
  });

  it("supports interactiveOnly filtering in findMobileCuaElements", () => {
    const all = parseAndroidUiAutomatorXml(SAMPLE_ANDROID_XML, { interactiveOnly: false });
    const nonInteractive = findMobileCuaElements(all.tree, { textContains: "Welcome" });
    expect(nonInteractive).toHaveLength(1);
    const interactiveOnly = findMobileCuaElements(all.tree, {
      textContains: "Welcome",
      interactiveOnly: true,
    });
    expect(interactiveOnly).toHaveLength(0);
    const interactiveBtn = findMobileCuaElements(all.tree, {
      textContains: "Sign In",
      interactiveOnly: true,
    });
    expect(interactiveBtn).toHaveLength(1);
  });

  it("ranks leaf/specific targets ahead of enclosing full-screen containers across Android, iOS, and HarmonyOS while keeping stable sibling order", () => {
    // 1. Android: full-screen scrollable/clickable container aggregates descendant text ("Home Settings Profile")
    const androidXml = `<hierarchy>
      <node class="android.widget.ScrollView" scrollable="true" clickable="true" enabled="true" bounds="[0,0][1080,2374]">
        <node class="android.widget.LinearLayout" clickable="true" enabled="true" bounds="[0,80][1080,240]">
          <node text="Home" class="android.widget.Button" clickable="true" enabled="true" bounds="[40,100][280,180]" />
          <node text="Settings &amp; Privacy" class="android.widget.Button" clickable="true" enabled="true" bounds="[300,100][700,180]" />
          <node text="Settings" resource-id="com.demo:id/btn_settings" class="android.widget.Button" clickable="true" enabled="true" bounds="[800,100][1040,180]" />
        </node>
      </node>
    </hierarchy>`;
    const parsedAndroid = parseAndroidUiAutomatorXml(androidXml, { interactiveOnly: true });
    const androidMatches = findMobileCuaElements(parsedAndroid.tree, { textContains: "Settings" });
    expect(androidMatches.length).toBeGreaterThanOrEqual(3);
    // Exact leaf button "Settings" MUST be index 0 (not the 1080x2374 ScrollView container!)
    expect(androidMatches[0]).toMatchObject({
      text: "Settings",
      resourceId: "com.demo:id/btn_settings",
      bounds: { x: 800, y: 100, width: 240, height: 80 },
    });
    // Partial leaf button "Settings & Privacy" ranks ahead of enclosing ancestors
    expect(androidMatches[1]?.text).toBe("Settings & Privacy");
    // Full-screen ScrollView container is demoted to the end
    expect(androidMatches[androidMatches.length - 1]?.bounds).toEqual({
      x: 0,
      y: 0,
      width: 1080,
      height: 2374,
    });

    // 2. Same-level siblings keep deterministic document order (index 0, index 1)
    const siblingsXml = `<hierarchy>
      <node text="Delete" resource-id="com.demo:id/del_first" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,200][300,280]" />
      <node text="Delete" resource-id="com.demo:id/del_second" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,320][260,390]" />
    </hierarchy>`;
    const parsedSiblings = parseAndroidUiAutomatorXml(siblingsXml, { interactiveOnly: true });
    const deleteMatches = findMobileCuaElements(parsedSiblings.tree, { textContains: "Delete" });
    expect(deleteMatches.map((n) => n.resourceId)).toEqual([
      "com.demo:id/del_first",
      "com.demo:id/del_second",
    ]);

    // 3. Actionable leaf ranks ahead of non-clickable header with identical text
    const headerVsBtnXml = `<hierarchy>
      <node text="Settings" resource-id="com.demo:id/title" class="android.widget.TextView" clickable="false" enabled="true" bounds="[40,100][240,160]" />
      <node text="Settings" resource-id="com.demo:id/action_btn" class="android.widget.Button" clickable="true" enabled="true" bounds="[40,1800][320,1900]" />
    </hierarchy>`;
    const parsedHeader = parseAndroidUiAutomatorXml(headerVsBtnXml, { interactiveOnly: false });
    const headerMatches = findMobileCuaElements(parsedHeader.tree, { textContains: "Settings" });
    expect(headerMatches[0]?.resourceId).toBe("com.demo:id/action_btn");

    // 4. iOS & HarmonyOS trees also prioritize leaf button over enclosing root container
    const iosTree = parseIosWdaOrIdbTree(
      {
        type: "XCUIElementTypeScrollView",
        frame: { x: 0, y: 0, width: 390, height: 844 },
        scrollable: true,
        children: [
          {
            type: "XCUIElementTypeButton",
            label: "Settings",
            name: "settings_btn",
            frame: { x: 260, y: 60, width: 100, height: 44 },
          },
        ],
      },
      { interactiveOnly: true },
    );
    expect(findMobileCuaElements(iosTree.tree, { textContains: "Settings" })[0]).toMatchObject({
      accessibilityId: "settings_btn",
      bounds: { x: 260, y: 60, width: 100, height: 44 },
    });

    const harmonyTree = parseHarmonyUitestLayoutJson(
      {
        attributes: {
          type: "Scroll",
          scrollable: "true",
          bounds: "[0,0][1080,2406]",
        },
        children: [
          {
            attributes: {
              type: "Button",
              id: "harmony_settings",
              text: "Settings",
              clickable: "true",
              bounds: "[760,120][1020,200]",
            },
          },
        ],
      },
      { interactiveOnly: true },
    );
    expect(findMobileCuaElements(harmonyTree.tree, { textContains: "Settings" })[0]).toMatchObject({
      resourceId: "harmony_settings",
      bounds: { x: 760, y: 120, width: 260, height: 80 },
    });
  });
});
