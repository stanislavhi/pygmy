const OPT = Symbol("optional");
export const Type = {
  Integer: (o = {}) => ({ ...o, type: "integer" }),
  String: (o = {}) => ({ ...o, type: "string" }),
  Optional: (s) => Object.assign({ ...s }, { [OPT]: true }),
  Object: (p) => ({ type: "object", properties: p, required: Object.keys(p).filter((k) => !p[k][OPT]) }),
};
