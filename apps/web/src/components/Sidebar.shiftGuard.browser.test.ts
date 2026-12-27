import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";

function mountList(container: HTMLElement, names: readonly string[]) {
  const list = document.createElement("ul");
  list.style.cssText = "position: relative; margin: 0; padding: 0; width: 200px; list-style: none";
  const pressed: string[] = [];
  const rows = new Map<string, HTMLLIElement>();
  const add = (name: string) => {
    const row = document.createElement("li");
    row.style.height = "40px";
    const button = document.createElement("button");
    button.textContent = name;
    button.addEventListener("click", () => pressed.push(name));
    row.append(button);
    list.append(row);
    rows.set(name, row);
  };
  for (const name of names) add(name);
  container.append(list);
  const guard = createSidebarShiftGuard(list);
  return {
    pressed,
    guard,
    button: (name: string) => rows.get(name)!.querySelector("button")!,
    add,
    remove: (name: string) => rows.get(name)!.remove(),
    [Symbol.dispose]: () => guard.dispose(),
  };
}

// Fake timers would not do: the browser runner advances them with real time while a userEvent
// command runs, so a slow click could outlast the guard's window before its press lands.
function manualClock() {
  let now = 0;
  const spy = vi.spyOn(performance, "now").mockImplementation(() => now);
  return {
    advance: (ms: number) => void (now += ms),
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

describe("sidebar shift guard", () => {
  it("drops a press on a row that slid up on its own, then accepts it after the delay", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using clock = manualClock();

    list.remove("A");
    list.guard.update();
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual([]);

    clock.advance(500);
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["B"]);
  });

  it("keeps rows that did not move, or barely moved, clickable", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using _clock = manualClock();

    list.remove("C");
    list.button("A").closest("ul")!.style.paddingTop = "2px";
    list.guard.update();
    await userEvent.click(list.button("A"));
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["A", "B"]);
  });

  it("lets the user act on the row their own press moved", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using _clock = manualClock();
    list.button("A").addEventListener("click", () => {
      list.remove("A");
      list.guard.update();
    });

    await userEvent.click(list.button("A"));
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["A", "B"]);
  });

  it("uses parent surface height for expanded rows and protects shifted delegated child rows", async () => {
    await using screen = await render(null);
    using clock = manualClock();

    const list = document.createElement("ul");
    list.style.cssText =
      "position: relative; margin: 0; padding: 0; width: 240px; list-style: none";
    const pressed: string[] = [];

    const above = document.createElement("li");
    above.style.height = "40px";
    list.append(above);

    const expanded = document.createElement("li");
    expanded.setAttribute("data-delegated-expanded", "");
    const surface = document.createElement("div");
    surface.setAttribute("data-sidebar-row", "parent");
    surface.style.height = "40px";
    const parentBtn = document.createElement("button");
    parentBtn.textContent = "Parent";
    parentBtn.addEventListener("click", () => pressed.push("Parent"));
    surface.append(parentBtn);
    expanded.append(surface);

    const tree = document.createElement("div");
    const addChild = (name: string) => {
      const btn = document.createElement("button");
      btn.setAttribute("data-delegated-child-key", name);
      btn.style.cssText = "display: block; height: 40px; width: 100%";
      btn.textContent = name;
      btn.addEventListener("click", () => pressed.push(name));
      tree.append(btn);
      return btn;
    };
    const childA = addChild("ChildA");
    const childB = addChild("ChildB");
    const childC = addChild("ChildC");
    const childD = addChild("ChildD");
    expanded.append(tree);
    list.append(expanded);
    screen.container.append(list);

    const guard = createSidebarShiftGuard(list);
    using _guard = { [Symbol.dispose]: () => guard.dispose() };

    // Total expanded <li> height is 200px, but parent surface is 40px; removing `above` (40px shift)
    // would be skipped if the guard used 200px/2 = 100px, yet must drop clicks on Parent.
    above.remove();
    guard.update();
    await userEvent.click(parentBtn);
    expect(pressed).toEqual([]);

    clock.advance(500);

    // Removing ChildA shifts ChildB up by 40px inside the same <li> without moving the parent <li>.
    childA.remove();
    guard.update();
    await userEvent.click(childB);
    expect(pressed).toEqual([]);

    // Non-shifted sibling still works once the window passes.
    clock.advance(500);
    await userEvent.click(childB);
    await userEvent.click(childC);
    await userEvent.click(childD);
    expect(pressed).toEqual(["ChildB", "ChildC", "ChildD"]);
  });
});
