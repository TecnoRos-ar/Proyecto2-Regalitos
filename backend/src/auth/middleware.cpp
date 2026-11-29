// src/auth/middleware.cpp
#include "auth/middleware.hpp"
#include "auth/crypto.hpp"
#include "auth/user_repo.hpp"
#include "config.hpp"
#include <cstdlib>

namespace auth {

static std::string jwt_secret() {
    return env("JWT_SECRET", "dev-only-secret-cambiar-en-prod");
}

static std::string get_cookie(const crow::request& req, const std::string& name) {
    auto h = req.get_header_value("Cookie");
    std::string key = name + "=";
    auto pos = h.find(key);
    if (pos == std::string::npos) return {};
    pos += key.size();
    auto end = h.find(';', pos);
    return h.substr(pos, end == std::string::npos ? std::string::npos : end - pos);
}

std::optional<AuthCtx> get_user(const crow::request& req, ConnectionPool& pool) {
    auto token = get_cookie(req, "session");
    if (token.empty()) return std::nullopt;
    auto payload = crypto::jwt_verify(token, jwt_secret());
    if (!payload || payload->value("purpose", "") != "session") return std::nullopt;
    auto conn = pool.acquire();
    pqxx::work tx{*conn};
    auto u = auth::find_by_id(tx, payload->value("sub", ""));
    if (!u || !u->active) { tx.commit(); return std::nullopt; }
    // Una sesión emitida antes del último cambio de contraseña ya no vale.
    auto changed = db::exec(tx,
        "SELECT floor(extract(epoch FROM password_changed_at))::bigint "
        "FROM users WHERE id = $1", u->id)[0][0].as<int64_t>();
    tx.commit();
    if (payload->value("sv", -1) != u->session_version) return std::nullopt;
    if (payload->value("iat", (int64_t)0) < changed) return std::nullopt;
    return AuthCtx{ u->id, u->email, u->role };
}

std::string client_ip(const crow::request& req) {
    bool proxy = env("TRUST_PROXY", "") == "1" || !env("RENDER", "").empty();
    auto xff = req.get_header_value("X-Forwarded-For");
    if (proxy && !xff.empty()) {
        auto last = xff.find_last_of(',');
        auto ip = xff.substr(last == std::string::npos ? 0 : last + 1);
        auto a = ip.find_first_not_of(' ');
        if (a != std::string::npos) return ip.substr(a, ip.find_last_not_of(' ') - a + 1);
    }
    return req.remote_ip_address;
}

crow::response unauthorized() {
    return crow::response{401, R"({"error":"no autorizado"})"};
}
crow::response forbidden() {
    return crow::response{403, R"({"error":"prohibido"})"};
}

} // namespace auth
