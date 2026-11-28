import apiClient from "./apiClient";

export const usuariosApi = {
  // GET /api/usuarios (Admin)
  listar: async (params = {}) => {
    const response = await apiClient.get("/usuarios", { params });
    return response.data;
  },

  // POST /api/usuarios (Admin)
  crear: async (data) => {
    const response = await apiClient.post("/usuarios", data);
    return response.data;
  },

  // PUT /api/usuarios/:id (Admin)
  actualizar: async (id, data) => {
    const response = await apiClient.put(`/usuarios/${id}`, data);
    return response.data;
  },

  // DELETE /api/usuarios/:id (Admin)
  eliminar: async (id) => {
    const response = await apiClient.delete(`/usuarios/${id}`);
    return response.data;
  },

  // GET /api/usuarios/me - Obtener perfil del usuario autenticado
  // Normaliza usuario_id/id y nombre_completo/nombre al exponer el perfil.
  obtenerPerfil: async () => {
    const response = await apiClient.get("/usuarios/me");
    const usuario = response.data.usuario || response.data;
    const id = usuario.id ?? usuario.usuario_id;
    const nombre = usuario.nombre ?? usuario.nombre_completo ?? "";
    return {
      ...usuario,
      id,
      usuario_id: usuario.usuario_id ?? id,
      nombre,
      nombre_completo: usuario.nombre_completo ?? nombre,
    };
  },

  // PUT /api/usuarios/me - Actualizar perfil del usuario autenticado
  // El backend espera: nombres, apellidos, telefono, direccion
  actualizarPerfil: async (data) => {
    const response = await apiClient.put("/usuarios/me", data);
    return response.data;
  },
};

export default usuariosApi;
