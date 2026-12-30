-- RPC error text was stored verbatim in executions.effect and served to group members. It can echo arguments,
-- signatures and URLs. Keep only the first host error name, as new records do.
UPDATE executions
   SET effect = jsonb_set(effect, '{error}', to_jsonb(coalesce(substring(effect->>'error' from
         'Error\((?:Contract|WasmVm|Context|Storage|Object|Crypto|Events|Budget|Value|Auth), (?:#[0-9]{1,10}|ArithDomain|IndexBounds|InvalidInput|MissingValue|ExistingValue|ExceededLimit|InvalidAction|InternalError|UnexpectedType|UnexpectedSize)\)'),
         'unclassified')))
 WHERE effect ? 'error';
