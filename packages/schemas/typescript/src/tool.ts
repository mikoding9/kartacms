/** Custom tools, experimental (D-255): tools/tool_manifest.schema.json, and README.md there. */

export type ToolFieldType = "text" | "integer" | "number" | "boolean" | "date" | "timestamp";

export interface ToolInput {
  name: string;
  kind: "vector" | "raster";
  geometry?: "point" | "line" | "polygon";
  title?: string;
  description?: string;
  /** Default true. */
  required?: boolean;
  /** What it means for the result when this optional input isn't given. */
  whenAbsent?: string;
}

interface Described {
  title?: string;
  description?: string;
}
export interface ToolStringParam extends Described {
  type: "string";
  enum?: string[];
  default?: string;
  minLength?: number;
  maxLength?: number;
  /** The value is the name of a field of this vector input. */
  "x-karta-field"?: { input: string; types?: ToolFieldType[] };
}
export interface ToolNumberParam extends Described {
  type: "integer" | "number";
  enum?: number[];
  default?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
}
export interface ToolBooleanParam extends Described {
  type: "boolean";
  default?: boolean;
}
export type ToolScalarParam = ToolStringParam | ToolNumberParam | ToolBooleanParam;
export interface ToolListParam extends Described {
  type: "array";
  items: ToolScalarParam;
  minItems?: number;
  maxItems: number;
  uniqueItems?: boolean;
  default?: unknown[];
}
export type ToolParam = ToolScalarParam | ToolListParam;

export interface ToolManifest {
  contract: 1;
  name: string;
  version: string;
  image?: string;
  title: string;
  description?: string;
  /** The first is the recipe's result so far. */
  inputs: ToolInput[];
  params: {
    type: "object";
    additionalProperties: false;
    required?: string[];
    properties: Record<string, ToolParam>;
  };
  output: {
    geometry: "point" | "line" | "polygon";
    keepsFieldsOf?: string;
    fields: (Described & { name: string; type: ToolFieldType })[];
  };
}
