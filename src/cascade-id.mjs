export const isCascadeId = (id) => typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id);
