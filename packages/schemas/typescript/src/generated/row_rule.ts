// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

/**
 * A row rule (D-084): which rows of a layer a role may read. It tests the layer's registered attributes, or whether the geometry intersects a polygon, and combines tests with all, any and not. Values are constants. A rule has at most 50 conditions and 1,000 polygon vertices; those limits, and that each attribute exists with a type that suits its operator, are checked when the rule is saved.
 */
export type RowRule =
  | RowRuleAll
  | RowRuleAny
  | RowRuleNot
  | RowRuleCompare
  | RowRuleMembership
  | RowRuleNullCheck
  | RowRuleContains
  | RowRuleIntersects;
export type Rule =
  | RowRuleAll
  | RowRuleAny
  | RowRuleNot
  | RowRuleCompare
  | RowRuleMembership
  | RowRuleNullCheck
  | RowRuleContains
  | RowRuleIntersects;
/**
 * The name of one of the layer's registered attributes.
 */
export type Attr = string;
/**
 * A constant: a string, a finite number or a boolean.
 */
export type Scalar = string | number | boolean;
/**
 * Linear rings: the outer ring first, then holes. Each ring is closed and has at least 4 positions.
 *
 * @minItems 1
 */
export type PolygonCoordinates = [
  [[number, number], [number, number], [number, number], [number, number], ...[number, number][]],
  ...[
    [number, number],
    [number, number],
    [number, number],
    [number, number],
    ...[number, number][],
  ][],
];

/**
 * Every rule must hold.
 */
export interface RowRuleAll {
  /**
   * @minItems 1
   */
  all: [Rule, ...Rule[]];
}
/**
 * At least one rule must hold.
 */
export interface RowRuleAny {
  /**
   * @minItems 1
   */
  any: [Rule, ...Rule[]];
}
/**
 * The rule must not hold.
 */
export interface RowRuleNot {
  not: Rule;
}
/**
 * Compares an attribute with a constant. A row whose attribute is null does not match.
 */
export interface RowRuleCompare {
  attr: Attr;
  op: "eq" | "ne" | "lt" | "le" | "gt" | "ge";
  value: Scalar;
}
/**
 * The attribute is (or is not) one of the values.
 */
export interface RowRuleMembership {
  attr: Attr;
  op: "in" | "not_in";
  /**
   * @minItems 1
   * @maxItems 200
   */
  values: [Scalar, ...Scalar[]];
}
/**
 * The attribute is (or is not) null.
 */
export interface RowRuleNullCheck {
  attr: Attr;
  op: "is_null" | "not_null";
}
/**
 * A text attribute contains the value, ignoring case.
 */
export interface RowRuleContains {
  attr: Attr;
  op: "contains";
  value: string;
}
/**
 * The row's geometry intersects the polygon, given in WGS84 (EPSG:4326) longitude and latitude.
 */
export interface RowRuleIntersects {
  op: "intersects";
  geometry:
    | {
        type: "Polygon";
        coordinates: PolygonCoordinates;
      }
    | {
        type: "MultiPolygon";
        /**
         * @minItems 1
         */
        coordinates: [PolygonCoordinates, ...PolygonCoordinates[]];
      };
}
