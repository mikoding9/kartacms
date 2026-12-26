/**
 * Tests only: @maplibre/maplibre-gl-style-spec, resolved through maplibre-gl by
 * vitest.config.ts. Only what the tests use is declared.
 */
declare module "karta-test-style-spec" {
  export function validateStyleMin(style: unknown): { message: string }[];
  export function createPropertyExpression(
    expression: unknown,
    rootKey: string,
    propertySpec: unknown,
  ): {
    result: "success" | "error";
    value: {
      evaluate(
        globals: { zoom: number },
        feature: { properties: Record<string, unknown> },
      ): unknown;
    };
  };
}
