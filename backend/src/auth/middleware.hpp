// src/auth/middleware.hpp
#pragma once
#include <crow.h>
#include <optional>
#include "db/pool.hpp"

namespace auth {

struct AuthCtx { std::string id, email, role; };

std::optional<AuthCtx> get_user(const crow::request& req,
                                ConnectionPool& pool);

// IP del cliente. X-Forwarded-For solo se toma con TRUST_PROXY=1 (o en Render): un
// proxy de confianza agrega la IP real al final; sin proxy, el cliente podria inventarla.
std::string client_ip(const crow::request& req);

// Helpers de respuesta
crow::response unauthorized();
crow::response forbidden();

} // namespace auth
