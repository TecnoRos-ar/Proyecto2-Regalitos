#include <crow.h>
#include <nlohmann/json.hpp>
#include "db/pool.hpp"
#include "auth/crypto.hpp"
#include "auth/user_repo.hpp"
#include "auth/middleware.hpp"
#include "config.hpp"
#include "auth/email_links.hpp"
#include "mail/mailer.hpp"
#include <algorithm>
#include <cctype>
#include <iostream>

using njson = nlohmann::json;
using namespace crow;

static std::string secret() {
    return env("JWT_SECRET", "dev-only-secret-cambiar-en-prod");
}
static const int SESSION_TTL = 8 * 3600;
static std::string make_session(const std::string& id, const std::string& email,
                                const std::string& role, int session_version) {
    njson p = {
        {"sub", id}, {"email", email}, {"role", role}, {"sv", session_version},
        {"purpose", "session"},
        {"iat", (int64_t)std::time(nullptr)},
        {"exp", (int64_t)std::time(nullptr) + SESSION_TTL}
    };
    return auth::crypto::jwt_sign(p, secret());
}
// REG-HAL-41: con HTTPS la cookie lleva Secure y no viaja por HTTP.
// COOKIE_SECURE=1/0 lo fuerza; si no está, se deduce de APP_URL.
static bool cookie_secure() {
    auto v = env("COOKIE_SECURE", "");
    if (v == "1" || v == "true")  return true;
    if (v == "0" || v == "false") return false;
    return env("APP_URL", "").rfind("https://", 0) == 0;
}
static std::string cookie_attrs() {
    return std::string("; Path=/; HttpOnly; SameSite=Lax") +
           (cookie_secure() ? "; Secure" : "");
}
static void set_cookie(crow::response& res, const std::string& token, int ttl) {
    res.set_header("Set-Cookie",
        "session=" + token + cookie_attrs() + "; Max-Age=" + std::to_string(ttl));
}
static void clear_cookie(crow::response& res) {
    res.set_header("Set-Cookie", "session=" + cookie_attrs() + "; Max-Age=0");
}
static std::string str_field(const njson& b, const char* k) {
    if (!b.contains(k) || !b[k].is_string()) return {};
    return b[k].get<std::string>();
}
static std::string lower_trim(std::string s) {
    auto a = s.find_first_not_of(" \t\r\n");
    auto z = s.find_last_not_of(" \t\r\n");
    s = a == std::string::npos ? "" : s.substr(a, z - a + 1);
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c){ return std::tolower(c); });
    return s;
}


// REG-HAL-58: los intentos fallidos se cuentan por cuenta y conexión (IP). Quien prueba
// contraseñas ajenas se bloquea a sí mismo; el dueño sigue entrando desde su conexión.
// Además, una misma conexión no puede fallar más de 30 veces en 15 minutos entre todas las cuentas.
static const int MAX_FAILS_ACCOUNT_IP = 5;
static const int MAX_FAILS_IP         = 30;

static bool throttled(pqxx::work& tx, const std::string& user_id, const std::string& ip) {
    auto r = db::exec(tx,
        "SELECT count(*) FILTER (WHERE user_id = $1), count(*) FROM login_failures "
        "WHERE ip = $2 AND created_at > now() - interval '15 minutes'",
        user_id, ip);
    return r[0][0].as<int>() >= MAX_FAILS_ACCOUNT_IP || r[0][1].as<int>() >= MAX_FAILS_IP;
}
static void record_failure(pqxx::work& tx, const std::string& user_id, const std::string& ip) {
    db::exec(tx, "DELETE FROM login_failures WHERE created_at < now() - interval '1 day'");
    db::exec(tx, "INSERT INTO login_failures (user_id, ip) VALUES ($1, $2)", user_id, ip);
}
static crow::response throttled_resp() {
    return crow::response{429, R"({"error":"demasiados intentos, probá en 15 minutos"})"};
}

void register_auth_routes(crow::SimpleApp& app, ConnectionPool& pool) {

    CROW_ROUTE(app, "/api/auth/login").methods("POST"_method)
    ([&pool](const crow::request& req) {
        auto body = njson::parse(req.body, nullptr, false);
        if (body.is_discarded()) return crow::response{400};

        auto email = body.value("email", "");
        auto pass  = body.value("password", "");
        if (email.empty() || pass.empty())
            return crow::response{400, R"({"error":"email y password requeridos"})"};

        auto conn = pool.acquire();
        pqxx::work tx{*conn};
        auto u = auth::find_by_email(tx, email);
        // REG-HAL-51 y 52: sin cuenta, o con cuenta inactiva y clave equivocada, la respuesta y el
        // tiempo son los mismos; el estado de la cuenta solo se informa a quien tiene la clave.
        static const std::string dummy_hash = auth::crypto::hash_password("regalitos-sin-cuenta");
        if (!u) {
            auth::crypto::verify_password(pass, dummy_hash);
            return crow::response{401, R"({"error":"credenciales inválidas"})"};
        }
        auto ip = auth::client_ip(req);
        if (throttled(tx, u->id, ip)) return throttled_resp();
        if (!auth::crypto::verify_password(pass, u->password_hash)) {
            record_failure(tx, u->id, ip);
            tx.commit();
            return crow::response{401, R"({"error":"credenciales inválidas"})"};
        }
        // El estado de la cuenta solo se informa a quien tiene la contraseña.
        if (!u->active)
            return crow::response{403, R"({"error":"usuario deshabilitado"})"};
        if (!u->email_verified) {
            auth::links::queue_verification(tx, u->id, u->email);
            tx.commit();
            return crow::response{403, njson({{"error",
                "Todavía no confirmaste tu correo. Te mandamos el enlace de nuevo: revisá tu "
                "casilla (y spam)."}, {"needs", "verify"}}).dump()};
        }
        db::exec(tx, "DELETE FROM login_failures WHERE user_id = $1 AND ip = $2", u->id, ip);
        db::exec(tx, "UPDATE users SET last_login_at = now() WHERE id = $1", u->id);
        tx.commit();

        auto token = make_session(u->id, u->email, u->role, u->session_version);
        crow::response res{200,
            njson({{"user",{{"id",u->id},{"email",u->email},
                           {"name",u->name},{"role",u->role}}}}).dump()};
        set_cookie(res, token, SESSION_TTL);
        return res;
    });

    CROW_ROUTE(app, "/api/auth/logout").methods("POST"_method)
    ([&pool](const crow::request& req) {
        // Invalida las sesiones abiertas de la cuenta, no solo la cookie de este navegador.
        if (auto me = auth::get_user(req, pool)) {
            auto conn = pool.acquire();
            pqxx::work tx{*conn};
            db::exec(tx, "UPDATE users SET session_version = session_version + 1 WHERE id = $1", me->id);
            tx.commit();
        }
        crow::response res{200, R"({"ok":true})"};
        clear_cookie(res);
        return res;
    });

    // ---- Registro: la cuenta entra después de confirmar el correo (REG-HAL-57) ----
    CROW_ROUTE(app, "/api/auth/register").methods("POST"_method)
    ([&pool](const crow::request& req) {
        if (env("ALLOW_REGISTRATION", "true") == "false")
            return crow::response{403, R"({"error":"el registro está deshabilitado"})"};
        auto body = njson::parse(req.body, nullptr, false);
        if (body.is_discarded() || !body.is_object()) return crow::response{400};
        auto email = lower_trim(str_field(body, "email"));
        auto pass  = str_field(body, "password");
        auto name  = str_field(body, "name");
        if (!db::is_email(email))
            return crow::response{400, R"({"error":"correo inválido"})"};
        if (pass.size() < 8 || pass.size() > 256 || db::is_blank(pass))
            return crow::response{400, R"({"error":"la contraseña tiene que tener al menos 8 caracteres"})"};
        if (name.size() > 120)
            return crow::response{400, R"({"error":"nombre demasiado largo"})"};

        auto ip   = auth::client_ip(req);
        auto hash = auth::crypto::hash_password(pass);
        auto conn = pool.acquire();
        pqxx::work tx{*conn};
        auto recent = db::exec(tx,
            "SELECT count(*) FROM audit_log WHERE action = 'user.register' "
            "AND metadata->>'ip' = $1 AND created_at > now() - interval '1 hour'",
            ip)[0][0].as<int>();
        if (recent >= 5)
            return crow::response{429, R"({"error":"demasiados registros desde esta conexión, probá más tarde"})"};

        auto r = db::exec(tx,
            "INSERT INTO users (email, password_hash, name, role, active, email_verified) "
            "SELECT $1, $2, NULLIF($3, ''), 'employee', true, false "
            "WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(email) = $1) "
            "ON CONFLICT (email) DO NOTHING RETURNING id",
            email, hash, name);
        std::string uid = r.empty() ? "" : r[0][0].as<std::string>();
        db::exec(tx,
            "INSERT INTO audit_log (user_id, action, metadata) "
            "VALUES (NULLIF($1, '')::uuid, 'user.register', $2::jsonb)",
            uid, njson({{"ip", ip}, {"created", !uid.empty()}}).dump());
        if (!uid.empty()) auth::links::queue_verification(tx, uid, email);
        tx.commit();

        // Misma respuesta exista o no la cuenta: no revela correos registrados.
        return crow::response{202,
            R"({"ok":true,"message":"Te mandamos un correo para confirmar tu cuenta. Abrí el enlace y después ingresá. Si ya tenías cuenta, ingresá o recuperá tu contraseña."})"};
    });

    // ---- Cambio de contraseña con sesión iniciada ----
    CROW_ROUTE(app, "/api/auth/password/change").methods("POST"_method)
    ([&pool](const crow::request& req) {
        auto me = auth::get_user(req, pool);
        if (!me) return auth::unauthorized();
        auto body = njson::parse(req.body, nullptr, false);
        if (body.is_discarded() || !body.is_object()) return crow::response{400};
        auto current = str_field(body, "current_password");
        auto next    = str_field(body, "new_password");
        if (current.empty())
            return crow::response{400, R"({"error":"falta la contraseña actual"})"};
        if (next.size() < 8 || next.size() > 256 || db::is_blank(next))
            return crow::response{400, R"({"error":"la contraseña nueva tiene que tener al menos 8 caracteres"})"};
        if (next == current)
            return crow::response{400, R"({"error":"la contraseña nueva tiene que ser distinta de la actual"})"};

        auto new_hash = auth::crypto::hash_password(next);
        auto conn = pool.acquire();
        pqxx::work tx{*conn};
        auto u = auth::find_by_id(tx, me->id);
        if (!u) return auth::unauthorized();
        auto ip = auth::client_ip(req);
        if (throttled(tx, u->id, ip)) return throttled_resp();
        if (!auth::crypto::verify_password(current, u->password_hash)) {
            record_failure(tx, u->id, ip);
            tx.commit();
            return crow::response{401, R"({"error":"la contraseña actual no es correcta"})"};
        }
        // Cierra las demás sesiones (session_version) y emite una nueva para esta.
        auto sv = db::exec(tx,
            "UPDATE users SET password_hash = $1, password_changed_at = now(), "
            "session_version = session_version + 1 "
            "WHERE id = $2 RETURNING session_version",
            new_hash, u->id)[0][0].as<int>();
        // REG-HAL-53: los enlaces de recuperación pedidos antes del cambio dejan de servir.
        db::exec(tx, "UPDATE password_resets SET used_at = now() "
                     "WHERE user_id = $1 AND used_at IS NULL", u->id);
        auth::log_audit(tx, u->id, "password.change", {{"ip", ip}});
        tx.commit();

        crow::response res{200, R"({"ok":true})"};
        set_cookie(res, make_session(u->id, u->email, u->role, sv), SESSION_TTL);
        return res;
    });

    CROW_ROUTE(app, "/api/auth/me").methods("GET"_method)
    ([&pool](const crow::request& req) {
        auto u = auth::get_user(req, pool);
        if (!u) return auth::unauthorized();
        return crow::response{200,
            njson({{"id",u->id},{"email",u->email},{"role",u->role}}).dump()};
    });
}
