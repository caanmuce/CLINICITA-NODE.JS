// src/context/AuthContext.jsx

import React, { createContext, useState, useEffect, useContext } from "react";
import { useNavigate } from "react-router-dom";
import apiClient from "../api/apiClient";

const AuthContext = createContext();

// Clave única de localStorage para el token (unificada)
const TOKEN_KEY = "authToken";
const USER_KEY = "clinicita_usuario";

// Mapea la respuesta de /api/usuarios/me al formato que espera el frontend
// Backend retorna: { usuario: { usuario_id, nombre_completo, correo, rol, paciente_id, medico_id, ... } }
// Frontend espera: { id, nombre, correo, rol, paciente_id, medico_id, ... }
export const normalizeUser = (backendUser) => {
  if (!backendUser) return null;
  const id = backendUser.id ?? backendUser.usuario_id;
  const nombre = backendUser.nombre ?? backendUser.nombre_completo ?? "";
  return {
    ...backendUser,
    id,
    usuario_id: backendUser.usuario_id ?? id,
    nombre,
    nombre_completo: backendUser.nombre_completo ?? nombre,
  };
};

export const AuthProvider = ({ children }) => {
  const navigate = useNavigate();
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  const clearAuthData = () => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  };

  // Refresca el usuario consultando /api/usuarios/me
  // Útil después de editar perfil para actualizar el estado global
  const refreshUser = async () => {
    try {
      const response = await apiClient.get("/usuarios/me");
      const backendUser = response.data.usuario;
      const userData = normalizeUser(backendUser);
      setUser(userData);
      localStorage.setItem(USER_KEY, JSON.stringify(userData));
      return userData;
    } catch (error) {
      console.error("Error refrescando usuario:", error);
      // Si falla (ej. 401), limpiar auth
      clearAuthData();
      setUser(null);
      setIsAuthenticated(false);
      throw error;
    }
  };

  // Check authentication status on mount
  useEffect(() => {
    const handleSessionExpired = () => {
      clearAuthData();
      setUser(null);
      setIsAuthenticated(false);
      navigate("/login", { replace: true });
    };

    window.addEventListener("clinicita:unauthorized", handleSessionExpired);
    return () =>
      window.removeEventListener("clinicita:unauthorized", handleSessionExpired);
  }, [navigate]);

  useEffect(() => {
    const token = localStorage.getItem(TOKEN_KEY);
    if (token) {
      const checkAuth = async () => {
        try {
          const response = await apiClient.get("/usuarios/me");
          const backendUser = response.data.usuario;
          const userData = normalizeUser(backendUser);
          setUser(userData);
          setIsAuthenticated(true);
          // Sincronizar USER_KEY si no existe
          localStorage.setItem(USER_KEY, JSON.stringify(userData));
        } catch (error) {
          console.error("Authentication failed:", error);
          clearAuthData();
          setIsAuthenticated(false);
          setUser(null);
        } finally {
          setLoading(false);
        }
      };
      checkAuth();
    } else {
      setTimeout(() => setLoading(false), 0);
    }
  }, []);

  const login = (token, userData) => {
    const normalizedUser = normalizeUser(userData);
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify(normalizedUser));
    setUser(normalizedUser);
    setIsAuthenticated(true);
  };

  const logout = () => {
    clearAuthData();
    setUser(null);
    setIsAuthenticated(false);
    navigate("/login", { replace: true });
  };

  return (
    <AuthContext.Provider
      value={{ isAuthenticated, user, loading, login, logout, refreshUser }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
