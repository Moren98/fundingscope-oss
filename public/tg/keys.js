/* Estado de las idempotencyKey por formulario (sin dependencias; se carga como <script> clásico y en node:test).
 * Regla: una clave solo se renueva cuando el servidor ha contestado (cualquier código HTTP). Si la petición quedó
 * sin respuesta (fallo de red), la clave y la marca `pending` se mantienen aunque se cambie de pestaña o de
 * formulario, para que el reintento use la misma clave y el servidor no ejecute dos veces. */
(function (root) {
  'use strict';
  function createKeyState(uuid) {
    const keys = new Map();
    const pending = new Set();
    return {
      // Clave actual del formulario (la crea si no hay).
      key(form) {
        if (!keys.has(form)) keys.set(form, uuid());
        return keys.get(form);
      },
      // Al abrir el formulario: clave nueva, salvo que haya una petición sin respuesta con la actual.
      open(form) {
        if (!pending.has(form)) keys.set(form, uuid());
        return keys.get(form);
      },
      // Justo antes de enviar: marca la petición como pendiente y devuelve la clave que viaja.
      begin(form) {
        pending.add(form);
        return this.key(form);
      },
      // El servidor contestó (cualquier estado): la próxima petición es otra orden.
      answered(form) {
        pending.delete(form);
        keys.set(form, uuid());
      },
      // Sin respuesta: se conserva todo para el reintento.
      failed(form) {
        pending.add(form);
      },
      isPending: (form) => pending.has(form),
    };
  }
  root.FsKeys = { createKeyState };
}(typeof window !== 'undefined' ? window : globalThis));
