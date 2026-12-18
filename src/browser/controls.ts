import type { NormalizedControl } from "../application/adapters/types.js";
import type { PageControlObservation } from "./transport-protocol.js";

function optionId(control: PageControlObservation) {
  return `${control.locator.strategy}:${control.locator.value}`;
}

export function normalizeGenericControls(
  controls: readonly PageControlObservation[],
): readonly NormalizedControl[] {
  const grouped = new Map<string, PageControlObservation[]>();
  const output: NormalizedControl[] = [];
  for (const control of controls) {
    if (
      (control.kind === "radio" || control.kind === "checkbox-group") &&
      control.groupName
    ) {
      const key = `${control.kind}:${control.groupName}`;
      grouped.set(key, [...(grouped.get(key) ?? []), control]);
    } else output.push({ ...control, widget: control.widget ?? "native" });
  }
  for (const members of grouped.values()) {
    const first = members[0]!;
    output.push({
      ...first,
      label: first.groupLabel ?? first.label,
      required: members.some(({ required }) => required),
      visible: members.some(({ visible }) => visible),
      disabled: members.every(({ disabled }) => disabled),
      checked: members.some(({ checked }) => checked),
      widget: first.widget ?? "native",
      groupId: first.groupName,
      options: members.map((member) => ({
        id: optionId(member),
        label: member.label ?? "",
        selected: member.checked ?? false,
      })),
    });
  }
  return output;
}
