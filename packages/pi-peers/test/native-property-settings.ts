import { propertySettings } from "../../../test-support/hegel-settings.js";

const PROCESS_BACKED_PROPERTY_CASE_LIMIT = 100;

export function nativePropertySettings(gateCases: number): ReturnType<typeof propertySettings> {
  const settings = propertySettings(gateCases);

  return {
    ...settings,
    testCases: Math.min(settings.testCases ?? gateCases, PROCESS_BACKED_PROPERTY_CASE_LIMIT),
  };
}
