import assert from "node:assert/strict";
import { journey, waitForAttribute } from "./browser";
import { fileRow, openFiles, writeDisk } from "./files";
import { endRun, memberWithName, startRun } from "./run";

const PYTHON = 'def greet(name):\n    return f"hello {name}"  # a greeting\n';

journey(
  "F8: code shows in the theme the system asks for, a chosen theme wins, and the choice survives a reload",
  async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await memberWithName(page, "f8");
    const runId = await startRun(page);
    const content = page.getByTestId("file-content");
    const toggle = page.getByTestId("file-theme-toggle");
    const openGreeting = async () => {
      await openFiles(page);
      await fileRow(page, "workspace/").click();
      await fileRow(page, "greet.py").click();
      await waitForAttribute(content, "data-state", "text");
      await waitForAttribute(content, "data-language", "python");
    };
    try {
      writeDisk(runId, "/workspace/greet.py", PYTHON);
      await openGreeting();

      // With no choice, the system setting decides, and a change to it is followed live.
      await waitForAttribute(content, "data-code-theme", "dark");
      // The code block has its own padding, so it fills the sheet body with no gap around it.
      const [body, code] = await Promise.all([
        page.getByTestId("file-sheet-body").boundingBox(),
        content.boundingBox(),
      ]);
      assert.ok(body && code, "the sheet body and the code are on screen");
      assert.ok(
        Math.abs(code.x - body.x) < 1 && Math.abs(code.y - body.y) < 1,
        "no gap around the code",
      );
      // The theme toggle sits in the code's top-right corner, so the header keeps Close on its row.
      const [toggleBox, edit, close] = await Promise.all([
        toggle.boundingBox(),
        page.getByTestId("file-edit").boundingBox(),
        page.getByTestId("file-sheet-close").boundingBox(),
      ]);
      assert.ok(toggleBox && edit && close, "the toggle and the header buttons are on screen");
      assert.ok(Math.abs(close.y - edit.y) < 1, "Close stays on the header's row");
      assert.ok(
        toggleBox.x >= code.x && toggleBox.x + toggleBox.width <= code.x + code.width + 1,
        "the toggle is inside the code block",
      );
      assert.ok(
        toggleBox.y >= code.y && toggleBox.y < code.y + 48,
        "the toggle is at the code's top",
      );
      await waitForAttribute(toggle, "aria-pressed", "true");
      await page.emulateMedia({ colorScheme: "light" });
      await waitForAttribute(content, "data-code-theme", "light");
      await waitForAttribute(toggle, "aria-pressed", "false");
      await page.emulateMedia({ colorScheme: "dark" });
      await waitForAttribute(content, "data-code-theme", "dark");

      // Pressing the toggle chooses, and the choice beats the system setting from then on.
      await toggle.click();
      await waitForAttribute(content, "data-code-theme", "light");
      assert.equal(await page.evaluate(() => localStorage.getItem("ctf.codeTheme")), "light");
      await page.emulateMedia({ colorScheme: "no-preference" });
      await page.emulateMedia({ colorScheme: "dark" });
      await waitForAttribute(content, "data-code-theme", "light");

      await page.reload();
      await openGreeting();
      await waitForAttribute(content, "data-code-theme", "light");
      await waitForAttribute(toggle, "aria-pressed", "false");
    } finally {
      await endRun(runId);
    }
  },
);
