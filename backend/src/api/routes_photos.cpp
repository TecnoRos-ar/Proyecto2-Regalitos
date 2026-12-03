// Fotos de las pulseras. La página achica la imagen y la manda como JPEG; acá solo se
// guarda y se sirve. El estado de la app referencia la foto por su id.
#include <crow.h>
#include <cstddef>
#include <string>
#include "db/pool.hpp"
#include "auth/middleware.hpp"

static constexpr std::size_t MAX_PHOTO_BYTES = 600 * 1024;
static constexpr int MAX_PHOTOS = 1000;

void register_photo_routes(crow::SimpleApp& app, ConnectionPool& pool) {

    CROW_ROUTE(app, "/api/photos").methods(crow::HTTPMethod::Post)
    ([&pool](const crow::request& req) {
        auto me = auth::get_user(req, pool);
        if (!me) return auth::unauthorized();
        const auto& b = req.body;
        if (b.size() > MAX_PHOTO_BYTES)
            return crow::response{413, R"({"error":"la foto es demasiado grande"})"};
        // Solo JPEG (empieza con FF D8 FF).
        if (b.size() < 4 || (unsigned char)b[0] != 0xFF || (unsigned char)b[1] != 0xD8 ||
            (unsigned char)b[2] != 0xFF)
            return crow::response{400, R"({"error":"la foto tiene que ser JPEG"})"};

        auto conn = pool.acquire();
        pqxx::work tx{*conn};
        if (tx.exec("SELECT count(*) FROM photos")[0][0].as<int>() >= MAX_PHOTOS)
            return crow::response{409, R"({"error":"hay demasiadas fotos guardadas"})"};
        pqxx::bytes_view data{reinterpret_cast<const std::byte*>(b.data()), b.size()};
        auto r = db::exec(tx,
            "INSERT INTO photos (data, uploaded_by) VALUES ($1, $2) RETURNING id", data, me->id);
        auto id = r[0][0].as<std::string>();
        tx.commit();
        crow::response res{201, R"({"id":")" + id + R"("})"};
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/api/photos/<string>").methods(crow::HTTPMethod::Get)
    ([&pool](const crow::request& req, std::string id) {
        auto me = auth::get_user(req, pool);
        if (!me) return auth::unauthorized();
        if (!db::is_uuid(id)) return crow::response{404};
        auto conn = pool.acquire();
        pqxx::work tx{*conn};
        auto r = db::exec(tx, "SELECT data FROM photos WHERE id = $1", id);
        tx.commit();
        if (r.empty()) return crow::response{404};
        auto data = r[0][0].as<pqxx::bytes>();
        crow::response res{200,
            std::string(reinterpret_cast<const char*>(data.data()), data.size())};
        res.set_header("Content-Type", "image/jpeg");
        res.set_header("X-Content-Type-Options", "nosniff");
        res.set_header("Cache-Control", "private, max-age=31536000, immutable");
        return res;
    });
}
