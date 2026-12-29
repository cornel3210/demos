export const jobTypes = {
  task: 'One-off task',
  small_contract: 'Small contract',
  medium_contract: 'Medium contract',
  large_contract: 'Large contract',
  full_time: 'Full-time',
  part_time: 'Part-time',
  temporary: 'Temporary',
  internship: 'Internship',
  service: 'Service offer'
}

export const serviceTypes = ['service']

export function expandContentConfig(config) {
  const expanded = structuredClone(config)
  if (expanded.jobFields) {
    for (const [type, fields] of Object.entries(expanded.postings)) {
      expanded.postings[type] = [...new Map([...expanded.jobFields, ...fields].map(field => [field.key, field])).values()]
    }
    delete expanded.jobFields
  }
  return expanded
}

export function validateJob(fields, schema) {
  const fail = message => { throw Object.assign(new Error(message), {status: 400}) }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) fail('Enter the job details.')
  const enabled = new Set(schema.map(field => field.key))
  for (const key of ['payMin', 'payMax']) {
    if (!enabled.has(key) || fields[key] == null || fields[key] === '') continue
    if (!Number.isFinite(Number(fields[key])) || Number(fields[key]) < 0) fail('Pay must be a non-negative number.')
  }
  if (enabled.has('payMin') && enabled.has('payMax') && fields.payMin !== '' && fields.payMax !== '' &&
      fields.payMin != null && fields.payMax != null && Number(fields.payMax) < Number(fields.payMin)) {
    fail('Maximum pay must be at least the minimum pay.')
  }
  if (enabled.has('deadline') && fields.deadline) {
    const date = String(fields.deadline)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date) fail('Enter a valid deadline (YYYY-MM-DD).')
  }
}
