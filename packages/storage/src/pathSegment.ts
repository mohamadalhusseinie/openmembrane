import { OpenMembraneError } from "@openmembrane/core";

/** Stored values become file names, so a value with path syntax must not select a file outside its directory. */
export function pathSegment(value: string): string {
  if (typeof value !== "string" || value === "" || value === "." || value === ".." || /[/\\\0]/.test(value)) {
    throw unsafeIdentifier();
  }
  return value;
}

export function unsafeIdentifier(): OpenMembraneError {
  return new OpenMembraneError({
    code: "STORAGE_ERROR",
    message: "A stored record contains an identifier that is not a valid file name.",
    safeMessage: "OpenMembrane refused a local record with an unsafe identifier.",
  });
}