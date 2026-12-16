import { LoadAssignment, TypeDecl, WireDecl } from "./declarations.js";
import { shouldRejectAbsentNullableKey } from "./field-emission-policy.js";

function mergeInheritedByKey<T>(groups: T[][], key: (item: T) => string): T[] {
  const order: string[] = [];
  const chosen = new Map<string, T>();
  for (const group of groups) {
    for (const item of group) {
      const itemKey = key(item);
      if (!chosen.has(itemKey)) order.push(itemKey);
      chosen.set(itemKey, item);
    }
  }
  return order.map((itemKey) => chosen.get(itemKey)!);
}

/**
 * Flatten transitive base members into targets that represent derived models by value.
 * Derived declarations override inherited members with the same name while retaining
 * the ancestor-defined field order.
 */
export function flattenInheritance(
  types: TypeDecl[],
  declarationUniverse: TypeDecl[] = types,
): TypeDecl[] {
  const typeKey = (typeName: TypeDecl["typeName"]): string =>
    `${typeName.namespace}.${typeName.name}`;
  const byName = new Map(
    declarationUniverse.map((type) => [typeKey(type.typeName), type]),
  );

  function ancestorChain(type: TypeDecl): TypeDecl[] {
    const chain: TypeDecl[] = [];
    const visited = new Set<string>([typeKey(type.typeName)]);
    let current = type.base ? byName.get(typeKey(type.base)) : undefined;
    while (current && !visited.has(typeKey(current.typeName))) {
      visited.add(typeKey(current.typeName));
      chain.unshift(current);
      current = current.base ? byName.get(typeKey(current.base)) : undefined;
    }
    return chain;
  }

  return types.map((type) => {
    if (!type.base) return type;
    const ancestors = ancestorChain(type);
    if (ancestors.length === 0) return type;

    const fields = mergeInheritedByKey(
      [...ancestors.map((ancestor) => ancestor.fields), type.fields],
      (field) => field.name,
    );
    const loadAssignments = mergeInheritedByKey(
      [
        ...ancestors.map((ancestor) => ancestor.load.assignments),
        type.load.assignments,
      ],
      (assignment) => assignment.fieldName,
    );
    const saveAssignments = mergeInheritedByKey(
      [
        ...ancestors.map((ancestor) => ancestor.save.assignments),
        type.save.assignments,
      ],
      (assignment) => assignment.fieldName,
    );
    const collectionHelpers = mergeInheritedByKey(
      [
        ...ancestors.map((ancestor) => ancestor.collectionHelpers),
        type.collectionHelpers,
      ],
      (helper) => helper.propertyName,
    );
    const wireSources = [
      ...ancestors.map((ancestor) => ancestor.wire),
      type.wire,
    ].filter((wire): wire is WireDecl => wire !== null);
    const wire =
      wireSources.length === 0
        ? null
        : {
            providers: Array.from(
              new Set(wireSources.flatMap((source) => source.providers)),
            ),
            mappings: mergeInheritedByKey(
              wireSources.map((source) => source.mappings),
              (mapping) => mapping.fieldName,
            ),
            ...(wireSources.some((source) => source.nested)
              ? { nested: true }
              : {}),
          };

    return {
      ...type,
      fields,
      load: { ...type.load, assignments: loadAssignments },
      save: { ...type.save, assignments: saveAssignments },
      collectionHelpers,
      wire,
    };
  });
}

/**
 * Required nullable (#339) load assignments a derived model inherits from its ancestors.
 * Targets whose derived loader does not delegate base-field loading still have to guard
 * these keys so a direct derived load keeps the "key required, null accepted" contract.
 */
export function inheritedRequiredNullableAssignments(
  type: TypeDecl,
  declarationUniverse: TypeDecl[],
): LoadAssignment[] {
  if (!type.base) return [];
  const own = new Set(type.load.assignments.map((a) => a.fieldName));
  const [flattened] = flattenInheritance([type], declarationUniverse);
  return flattened.load.assignments.filter(
    (assignment) =>
      shouldRejectAbsentNullableKey(assignment) && !own.has(assignment.fieldName),
  );
}
