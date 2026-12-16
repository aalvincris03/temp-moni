import logging
import math
import re
import threading
from base64 import b64decode as dc
from collections import deque
from datetime import datetime
from io import BytesIO

from flask import Flask, jsonify, render_template, request, send_file
from openpyxl import Workbook
from openpyxl.styles import Font
from werkzeug.utils import secure_filename
from supabase import create_client

app = Flask(__name__)
logger = logging.getLogger(__name__)


@app.after_request
def prevent_api_cache(response):
    if request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response


SUPABASE_URL = dc("aHR0cHM6Ly9hbnVlZ2FrcnRubmFpdGdtYWFraC5zdXBhYmFzZS5jbw==").decode("utf-8")
SUPABASE_PUBLISHABLE_KEY = dc("c2JfcHVibGlzaGFibGVfeFRKVDdsSXJVXy01ZVlMekJ5bGl1QV9YUkMyak1ybg==").decode("utf-8")

WARNING_TEMP = 30.0
CRITICAL_TEMP = 35.0
PAGE_SIZE = 1000
READING_LIMITS = {30, 50, 100, 1000}

lock = threading.Lock()
temperature_data = {}
last_sensor_id = 0
sensor_data_initialized = False


def get_supabase_client():
    return create_client(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY)


def get_status(temp):
    if temp is None:
        return "NO DATA"
    if temp >= CRITICAL_TEMP:
        return "CRITICAL"
    if temp >= WARNING_TEMP:
        return "WARNING"
    return "NORMAL"


def process_sensor_row(row):
    global last_sensor_id

    row_id = row.get("id")
    if row_id is not None:
        last_sensor_id = max(last_sensor_id, int(row_id))

    location = str(row.get("location") or "").strip()
    if not location:
        return

    line = temperature_data.setdefault(
        location,
        {
            "location": location,
            "temperature": None,
            "humidity": None,
            "lowest": None,
            "highest": None,
            "humidity_lowest": None,
            "humidity_highest": None,
            "status": "NO DATA",
            "time": "",
            "date": "",
            "history": deque(maxlen=1000),
        },
    )

    raw_temperature = row.get("temperature")
    try:
        temperature = float(raw_temperature) if raw_temperature is not None else None
    except (TypeError, ValueError):
        temperature = None
    if temperature is not None and not math.isfinite(temperature):
        temperature = None

    raw_humidity = row.get("humidity")
    try:
        humidity = float(raw_humidity) if raw_humidity is not None else None
    except (TypeError, ValueError):
        humidity = None
    if humidity is not None and not math.isfinite(humidity):
        humidity = None

    if temperature is not None:
        line["temperature"] = temperature
        line["lowest"] = (
            temperature
            if line["lowest"] is None
            else min(line["lowest"], temperature)
        )
        line["highest"] = (
            temperature
            if line["highest"] is None
            else max(line["highest"], temperature)
        )

    if humidity is not None:
        line["humidity_lowest"] = (
            humidity
            if line["humidity_lowest"] is None
            else min(line["humidity_lowest"], humidity)
        )
        line["humidity_highest"] = (
            humidity
            if line["humidity_highest"] is None
            else max(line["humidity_highest"], humidity)
        )

    if temperature is not None or humidity is not None:
        line["history"].append(
            {
                "time": row.get("time") or row.get("created_at") or "",
                "date": row.get("date") or "",
                "temperature": temperature,
                "humidity": humidity,
            }
        )

    line["humidity"] = humidity
    line["time"] = row.get("time") or row.get("created_at") or ""
    line["date"] = row.get("date") or ""
    line["status"] = get_status(line["temperature"])


def fetch_sensor_rows(client, *, initial_load):
    global sensor_data_initialized

    offset = 0
    while True:
        query = (
            client.table("temperature_monitoring")
            .select("id,location,humidity,temperature,date,time,status,created_at")
            .order("id")
        )
        if not initial_load:
            query = query.gt("id", last_sensor_id)

        rows = query.range(offset, offset + PAGE_SIZE - 1).execute().data or []
        for row in rows:
            process_sensor_row(row)

        if len(rows) < PAGE_SIZE:
            break
        offset += PAGE_SIZE

    sensor_data_initialized = True


def get_location_controls(client, locations):
    existing_rows = (
        client.table("device_controls")
        .select("location,power,sending,power_locked,sending_locked")
        .execute()
        .data
        or []
    )
    existing = {row["location"]: row for row in existing_rows}
    missing = [location for location in locations if location not in existing]

    if missing:
        client.table("device_controls").upsert(
            [
                {"location": location, "power": True, "sending": True}
                for location in missing
            ],
            on_conflict="location",
            ignore_duplicates=True,
        ).execute()
        existing_rows = (
            client.table("device_controls")
            .select("location,power,sending,power_locked,sending_locked")
            .execute()
            .data
            or []
        )
        existing = {row["location"]: row for row in existing_rows}

    return existing


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/show-data")
def show_data():
    return render_template("show_data.html")


@app.route("/api/show-data")
def get_show_data():
    try:
        selected_date = request.args.get("date", "").strip()
        selected_location = request.args.get("location", "").strip()

        return jsonify(fetch_show_data(selected_date, selected_location))
    except Exception:
        logger.exception("Unable to load read-only sensor data.")
        return jsonify({"message": "Unable to load sensor data."}), 502


def fetch_show_data(selected_date, selected_location):
    client = get_supabase_client()
    locations = set()
    offset = 0

    while True:
        location_rows = (
            client.table("temperature_monitoring")
            .select("location")
            .order("id")
            .range(offset, offset + PAGE_SIZE - 1)
            .execute()
            .data
            or []
        )
        for row in location_rows:
            location = str(row.get("location") or "").strip()
            if location:
                locations.add(location)

        if len(location_rows) < PAGE_SIZE:
            break
        offset += PAGE_SIZE

    control_rows = (
        client.table("device_controls")
        .select("location")
        .execute()
        .data
        or []
    )
    for row in control_rows:
        location = str(row.get("location") or "").strip()
        if location:
            locations.add(location)

    data = []
    offset = 0

    while True:
        rows = (
            client.table("temperature_monitoring")
            .select("id,location,temperature,humidity,date,time,created_at")
            .order("id", desc=True)
            .range(offset, offset + PAGE_SIZE - 1)
            .execute()
            .data
            or []
        )

        for row in rows:
            location = str(row.get("location") or "").strip()
            if location:
                locations.add(location)

            row_date = normalize_history_date(
                row.get("date") or row.get("created_at")
            )
            if selected_date and row_date != selected_date:
                continue
            if selected_location and location != selected_location:
                continue

            data.append(
                {
                    "id": row.get("id"),
                    "date": row.get("date") or "",
                    "time": row.get("time") or "",
                    "location": location,
                    "temperature": row.get("temperature"),
                    "humidity": row.get("humidity"),
                }
            )

        if len(rows) < PAGE_SIZE:
            break
        offset += PAGE_SIZE

    return {"data": data, "locations": sorted(locations)}


@app.route("/api/show-data/export")
def export_show_data():
    selected_date = request.args.get("date", "").strip()
    selected_location = request.args.get("location", "").strip()

    try:
        records = fetch_show_data(selected_date, selected_location)["data"]
        workbook = Workbook()
        worksheet = workbook.active
        worksheet.title = "Temperature Data"
        worksheet.append(
            ["Date Time", "Location", "Temperature (°C)", "Humidity (%)"]
        )
        for record in records:
            worksheet.append(
                [
                    " · ".join(
                        value for value in (record["date"], record["time"]) if value
                    )
                    or "--",
                    record["location"] or "--",
                    _excel_number(record["temperature"]),
                    _excel_number(record["humidity"]),
                ]
            )
            for cell in worksheet[worksheet.max_row]:
                if isinstance(cell.value, str):
                    cell.data_type = "s"

        worksheet.freeze_panes = "A2"
        worksheet.auto_filter.ref = worksheet.dimensions
        for column, width in {"A": 24, "B": 28, "C": 22, "D": 18}.items():
            worksheet.column_dimensions[column].width = width
        for cell in worksheet[1]:
            cell.font = Font(bold=True)
        for row in worksheet.iter_rows(min_row=2, min_col=3, max_col=4):
            for cell in row:
                if cell.value is not None:
                    cell.number_format = "0.0"

        output = BytesIO()
        workbook.save(output)
        output.seek(0)
        filename_filters = secure_filename(
            f"{selected_date or 'all-dates'}_{selected_location or 'all-locations'}"
        )
        return send_file(
            output,
            as_attachment=True,
            download_name=f"temperature_data_{filename_filters}.xlsx",
            mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )
    except Exception:
        logger.exception("Unable to export Show Data to Excel.")
        return jsonify({"message": "Unable to export sensor data."}), 502


def _excel_number(value):
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return str(value)
    return number if math.isfinite(number) else None


@app.route("/api/temperatures")
def get_temperatures():
    global sensor_data_initialized

    try:
        reading_count = int(request.args.get("readings", "100"))
    except ValueError:
        return jsonify({"message": "Readings must be 30, 50, 100, or 1000."}), 400
    if reading_count not in READING_LIMITS:
        return jsonify({"message": "Readings must be 30, 50, 100, or 1000."}), 400

    try:
        client = get_supabase_client()
        with lock:
            fetch_sensor_rows(client, initial_load=not sensor_data_initialized)
            locations = sorted(temperature_data)
            controls = get_location_controls(client, locations)
            result = []

            for location in locations:
                line = temperature_data[location]
                control = controls.get(location, {})
                result.append(
                    {
                        **line,
                        "history": list(line["history"])[-reading_count:],
                        "power": control.get("power") is True,
                        "sending": control.get("sending") is True,
                        "power_locked": control.get("power_locked") is True,
                        "sending_locked": control.get("sending_locked") is True,
                    }
                )

        return jsonify({"locations": result})
    except Exception:
        logger.exception("Unable to load temperature data.")
        return jsonify({"message": "Unable to load data.\nPlease contact the Developer."}), 502


def parse_history_date():
    selected_date = request.args.get("date", "")
    try:
        parsed_date = datetime.strptime(selected_date, "%Y-%m-%d")
    except ValueError:
        return None
    if parsed_date.strftime("%Y-%m-%d") != selected_date:
        return None
    return selected_date


def normalize_history_date(value):
    if not isinstance(value, str):
        return None

    cleaned = value.strip()
    compact = cleaned.replace(" ", "")
    if compact[:4].isdigit() and "-" in compact:
        try:
            return datetime.strptime(compact[:10], "%Y-%m-%d").strftime("%Y-%m-%d")
        except ValueError:
            pass

    if "/" in cleaned:
        for date_format in (
            "%m/%d/%Y",
            "%d/%m/%Y",
            "%Y/%m/%d",
        ):
            try:
                return datetime.strptime(cleaned, date_format).strftime("%Y-%m-%d")
            except ValueError:
                continue

    if "-" in cleaned:
        for date_format in (
            "%d-%m-%Y",
            "%d-%b-%Y",
            "%d-%B-%Y",
        ):
            try:
                return datetime.strptime(cleaned, date_format).strftime("%Y-%m-%d")
            except ValueError:
                continue

    for date_format in (
        "%b%d,%Y",
        "%B%d,%Y",
        "%b %d, %Y",
        "%B %d, %Y",
    ):
        try:
            return datetime.strptime(cleaned, date_format).strftime("%Y-%m-%d")
        except ValueError:
            continue
    try:
        return datetime.strptime(compact, "%b%d,%Y").strftime("%Y-%m-%d")
    except ValueError:
        pass
    try:
        return datetime.strptime(compact, "%B%d,%Y").strftime("%Y-%m-%d")
    except ValueError:
        pass
    return None


def get_hour_from_time(value):
    if not isinstance(value, str):
        return None
    parts = value.strip().split()
    try:
        hour = int(parts[0].split(":", 1)[0])
    except ValueError:
        return None
    if len(parts) > 1 and parts[1].upper() in ("AM", "PM"):
        if not 1 <= hour <= 12:
            return None
        hour = hour % 12
        if parts[1].upper() == "PM":
            hour += 12
    return hour if 0 <= hour <= 23 else None


@app.route("/api/history-ranges")
def get_history_ranges():
    selected_date = parse_history_date()
    if selected_date is None:
        return jsonify({"message": "Date must use YYYY-MM-DD format."}), 400

    try:
        client = get_supabase_client()
        available_hours = set()
        offset = 0

        while True:
            rows = (
                client.table("temperature_monitoring")
                .select("date,time,created_at")
                .order("time")
                .range(offset, offset + PAGE_SIZE - 1)
                .execute()
                .data
                or []
            )
            for row in rows:
                row_date = normalize_history_date(
                    row.get("date") or row.get("created_at")
                )
                if row_date != selected_date:
                    continue
                hour = get_hour_from_time(row.get("time"))
                if hour is not None:
                    available_hours.add(hour)

            if len(rows) < PAGE_SIZE:
                break
            offset += PAGE_SIZE

        return jsonify(
            {
                "ranges": [
                    {
                        "value": f"{hour:02d}",
                        "label": f"{hour:02d}:00 - {hour:02d}:59",
                    }
                    for hour in sorted(available_hours)
                ]
            }
        )
    except Exception:
        logger.exception("Unable to load available history ranges from Supabase.")
        return jsonify({"message": "Unable to load available time ranges."}), 502


@app.route("/api/history")
def get_history():
    selected_date = parse_history_date()
    if selected_date is None:
        return jsonify({"message": "Date must use YYYY-MM-DD format."}), 400

    selected_hour = request.args.get("hour", "")
    try:
        hour = int(selected_hour)
    except ValueError:
        return jsonify({"message": "Select an available one-hour time range."}), 400
    if not 0 <= hour <= 23:
        return jsonify({"message": "Select an available one-hour time range."}), 400

    reading_option = request.args.get("readings", "100")
    if reading_option != "all":
        try:
            reading_count = int(reading_option)
        except ValueError:
            return jsonify({"message": "Readings must be all, 30, 50, 100, or 1000."}), 400
        if reading_count not in READING_LIMITS:
            return jsonify({"message": "Readings must be all, 30, 50, 100, or 1000."}), 400
    else:
        reading_count = None

    try:
        client = get_supabase_client()
        histories = {}
        offset = 0

        while True:
            rows = (
                client.table("temperature_monitoring")
                .select("id,location,temperature,humidity,date,time,created_at")
                .order("time")
                .order("id")
                .range(offset, offset + PAGE_SIZE - 1)
                .execute()
                .data
                or []
            )

            for row in rows:
                row_date = normalize_history_date(
                    row.get("date") or row.get("created_at")
                )
                if row_date != selected_date:
                    continue
                if get_hour_from_time(row.get("time")) != hour:
                    continue
                location = str(row.get("location") or "").strip()
                if not location:
                    continue

                histories.setdefault(location, []).append(
                    {
                        "time": row.get("time") or "",
                        "date": row.get("date") or selected_date,
                        "temperature": row.get("temperature"),
                        "humidity": row.get("humidity"),
                    }
                )

            if len(rows) < PAGE_SIZE:
                break
            offset += PAGE_SIZE

        if reading_count is not None:
            histories = {
                location: readings[-reading_count:]
                for location, readings in histories.items()
            }

        return jsonify({"history": histories})
    except Exception:
        logger.exception("Unable to load selected history from Supabase.")
        return jsonify({"message": "Unable to load selected history."}), 502


@app.route("/api/device-controls", methods=["POST"])
def update_device_control():
    data = request.get_json(silent=True) or {}
    location = data.get("location")
    control = data.get("control")
    value = data.get("value")
    action = data.get("action")

    if not isinstance(location, str) or not location.strip():
        return jsonify({"message": "A valid location is required."}), 400
    location = location.strip()
    if control not in ("power", "sending"):
        return jsonify({"message": "A valid control and boolean value are required."}), 400

    try:
        client = get_supabase_client()
        with lock:
            if location not in temperature_data:
                return jsonify({"message": "Temperature location not found."}), 404

            if action in ("lock", "unlock"):
                pin = data.get("pin")
                if not isinstance(pin, str) or not re.fullmatch(r"[0-9]{4}", pin):
                    return jsonify({"message": "Incorrect PIN. Please try again."}), 401

                try:
                    pin_is_valid = (
                        client
                        .rpc("verify_control_pin", {"p_pin": pin})
                        .execute()
                        .data
                    )
                except Exception:
                    logger.exception("Unable to verify the control PIN in Supabase.")
                    return jsonify(
                        {"message": "Unable to verify the control PIN in Supabase."}
                    ), 502
                if pin_is_valid is not True:
                    return jsonify({"message": "Incorrect PIN. Please try again."}), 401

                client.table("device_controls").upsert(
                    {"location": location},
                    on_conflict="location",
                    ignore_duplicates=True,
                ).execute()
                locked = action == "lock"
                client.table("device_controls").update(
                    {f"{control}_locked": locked}
                ).eq("location", location).execute()

                return jsonify(
                    {
                        "success": True,
                        "location": location,
                        "control": control,
                        "action": action,
                        "locked": locked,
                    }
                )

            if not isinstance(value, bool):
                return jsonify({"message": "A valid control and boolean value are required."}), 400
            control_rows = (
                client.table("device_controls")
                .select(f"{control}_locked")
                .eq("location", location)
                .execute()
                .data
                or []
            )
            if control_rows and control_rows[0].get(f"{control}_locked") is True:
                return jsonify({"message": "This control is locked."}), 423

            client.table("device_controls").upsert(
                {"location": location},
                on_conflict="location",
                ignore_duplicates=True,
            ).execute()
            client.table("device_controls").update(
                {
                    control: value,
                    "updated_at": datetime.now().astimezone().isoformat(),
                }
            ).eq(
                "location", location
            ).execute()

        return jsonify(
            {
                "success": True,
                "location": location,
                "control": control,
                "value": value,
            }
        )
    except Exception:
        logger.exception("Unable to update device control in Supabase.")
        return jsonify({"message": "Unable to save the control setting."}), 502


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=4134, debug=False)
