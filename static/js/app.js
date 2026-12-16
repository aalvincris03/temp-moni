let temperatureChart = null;
let humidityChart = null;
let temperatureData = [];
let historyData = {};
let selectedLocation = "";
let selectedReadingCount = 100;
let selectedDate = "";
let selectedHour = "";
let historyMode = "readings";
let loadErrorShown = false;
let historyErrorShown = false;
const lockedControls = new Set();
let pendingControlAction = null;

function updateDate() {
    document.getElementById("current-date").textContent =
        new Date().toLocaleDateString("en-PH", {
            year: "numeric",
            month: "short",
            day: "numeric"
        });
}

function showToast(message) {
    document.getElementById("toast-message").textContent = message;
    bootstrap.Toast.getOrCreateInstance(
        document.getElementById("systemToast")
    ).show();
}

function getStatusClass(status) {
    if (status === "WARNING") return "status-warning";
    if (status === "CRITICAL") return "status-critical";
    if (status === "NO DATA") return "status-no-data";
    return "status-normal";
}

function renderTemperatureCards() {
    const container = document.getElementById("temperature-container");
    container.replaceChildren();
    lockedControls.clear();
    temperatureData.forEach(location => {
        if (location.power_locked) {
            lockedControls.add(getControlLockKey(location.location, "power"));
        }
        if (location.sending_locked) {
            lockedControls.add(getControlLockKey(location.location, "sending"));
        }
    });

    if (temperatureData.length === 0) {
        const emptyState = document.createElement("div");
        emptyState.className = "col-12 empty-state";
        emptyState.textContent = "Waiting for sensor data from Supabase...";
        container.appendChild(emptyState);
        return;
    }

    temperatureData.forEach(location => {
        const column = document.createElement("div");
        column.className = "col-xl-4 col-md-6";
        column.dataset.location = location.location;
        const isSelected = location.location === selectedLocation;
        column.innerHTML = `
            <article class="temperature-card">
                <div class="line-card-header">
                    <div class="location-name"></div>
                    <span class="status-badge"></span>
                </div>

                <div class="measurement-grid">
                    <section class="measurement-panel">
                        <div class="measurement-label">ACTUAL TEMPERATURE</div>
                        <div class="measurement-value temperature-value"></div>
                        <div class="measurement-range">
                            <span>Lowest <strong class="temperature-lowest"></strong></span>
                            <span>Highest <strong class="temperature-highest"></strong></span>
                        </div>
                    </section>
                    <section class="measurement-panel humidity-panel">
                        <div class="measurement-label">ACTUAL HUMIDITY</div>
                        <div class="measurement-value humidity-value"></div>
                        <div class="measurement-range">
                            <span>Lowest <strong class="humidity-lowest"></strong></span>
                            <span>Highest <strong class="humidity-highest"></strong></span>
                        </div>
                    </section>
                </div>

                <div class="temp-details reading-time">
                    <span>Last reading</span>
                    <strong class="time-value"></strong>
                </div>

                <div class="control-row" data-control-row="power">
                    <div>
                        <div class="control-title">Power</div>
                        <span class="control-indicator power-indicator"></span>
                    </div>
                    <button class="control-lock-button d-none" type="button"
                            data-control-lock="power" aria-label="Unlock power control">
                        <i class="bi bi-lock-fill"></i>
                    </button>
                    <label class="toggle-switch" aria-label="Toggle power">
                        <input type="checkbox" class="control-toggle" data-control="power">
                        <span class="toggle-slider"></span>
                    </label>
                </div>

                <div class="control-row" data-control-row="sending">
                    <div>
                        <div class="control-title">Email sending</div>
                        <span class="control-indicator sending-indicator"></span>
                    </div>
                    <button class="control-lock-button d-none" type="button"
                            data-control-lock="sending" aria-label="Unlock email sending control">
                        <i class="bi bi-lock-fill"></i>
                    </button>
                    <label class="toggle-switch" aria-label="Toggle email sending">
                        <input type="checkbox" class="control-toggle" data-control="sending">
                        <span class="toggle-slider"></span>
                    </label>
                </div>
            </article>
        `;

        if (isSelected) {
            column.querySelector(".temperature-card").classList.add("temperature-card-selected");
        }

        column.querySelector(".location-name").textContent = location.location;

        const status = column.querySelector(".status-badge");
        status.textContent = location.status;
        status.classList.add(getStatusClass(location.status));

        column.querySelector(".temperature-value").textContent =
            formatTemperature(location.temperature);
        column.querySelector(".temperature-lowest").textContent =
            formatTemperature(location.lowest);
        column.querySelector(".temperature-highest").textContent =
            formatTemperature(location.highest);
        column.querySelector(".humidity-value").textContent =
            formatHumidity(location.humidity);
        column.querySelector(".humidity-lowest").textContent =
            formatHumidity(location.humidity_lowest);
        column.querySelector(".humidity-highest").textContent =
            formatHumidity(location.humidity_highest);
        const lastReadingDate = location.date
            ? formatHistoryDate(location.date)
            : "";
        column.querySelector(".time-value").textContent =
            [lastReadingDate, location.time].filter(Boolean).join(" · ") || "--";

        setControlDisplay(column, "power", location.power);
        setControlDisplay(column, "sending", location.sending);

        column.querySelectorAll(".control-row").forEach(row => {
            const control = row.dataset.controlRow;
            const lockKey = getControlLockKey(location.location, control);
            let lockPressTimer = null;
            let holdTriggered = false;
            let suppressNextClick = false;

            const clearLockPress = event => {
                window.clearTimeout(lockPressTimer);
                if (holdTriggered) {
                    event.preventDefault();
                    event.stopPropagation();
                }
            };

            row.addEventListener("pointerdown", event => {
                if (
                    event.button !== 0 ||
                    lockedControls.has(lockKey) ||
                    event.target.closest(".control-lock-button")
                ) {
                    return;
                }

                holdTriggered = false;
                lockPressTimer = window.setTimeout(() => {
                    holdTriggered = true;
                    suppressNextClick = true;
                    openControlPinModal(location.location, control, "lock");
                    window.setTimeout(() => {
                        suppressNextClick = false;
                    }, 500);
                }, 3000);
            });
            row.addEventListener("pointerup", clearLockPress);
            row.addEventListener("pointercancel", clearLockPress);
            row.addEventListener("pointerleave", clearLockPress);
            row.addEventListener("click", event => {
                if (!suppressNextClick) return;
                event.preventDefault();
                event.stopPropagation();
                suppressNextClick = false;
            });

            row.addEventListener("contextmenu", event => {
                if (lockedControls.has(lockKey)) return;
                event.preventDefault();
                openControlPinModal(location.location, control, "lock");
            });
        });

        column.querySelectorAll("[data-control-lock]").forEach(lockButton => {
            lockButton.addEventListener("click", event => {
                event.stopPropagation();
                openControlPinModal(
                    location.location,
                    lockButton.dataset.controlLock,
                    "unlock"
                );
            });
        });

        column.querySelectorAll(".control-toggle").forEach(toggle => {
            toggle.addEventListener("change", () => {
                updateDeviceControl(location.location, toggle);
            });
        });

        column.querySelector(".temperature-card").addEventListener("click", event => {
            if (event.target.closest(".control-row")) return;
            selectLocation(
                selectedLocation === location.location
                    ? ""
                    : location.location
            );
        });

        container.appendChild(column);
    });
}

function formatTemperature(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) {
        return "--";
    }
    return `${Number(value).toFixed(1)} °C`;
}

function formatHumidity(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) {
        return "--";
    }
    return `${Number(value).toFixed(1)}%`;
}

function formatHistoryDate(value) {
    if (!value) return "";

    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const [year, month, day] = value.split("-").map(Number);
        return new Date(year, month - 1, day).toLocaleDateString("en-PH", {
            year: "numeric",
            month: "short",
            day: "numeric"
        });
    }

    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
        return date.toLocaleDateString("en-PH", {
            year: "numeric",
            month: "short",
            day: "numeric"
        });
    }
    return value;
}

function setControlDisplay(card, control, enabled) {
    const toggle = card.querySelector(`[data-control="${control}"]`);
    const indicator = card.querySelector(`.${control}-indicator`);
    const locked = lockedControls.has(
        getControlLockKey(card.closest("[data-location]").dataset.location, control)
    );
    toggle.checked = enabled === true;
    toggle.disabled = locked;
    toggle.closest(".toggle-switch").classList.toggle("d-none", locked);
    const lockButton = card.querySelector(`[data-control-lock="${control}"]`);
    lockButton.classList.toggle("d-none", !locked);
    indicator.textContent = control === "sending"
        ? `Email sending ${enabled ? "ON" : "OFF"}`
        : `Power ${enabled ? "ON" : "OFF"}`;
    indicator.classList.toggle("is-on", enabled === true);
    indicator.classList.toggle("is-off", enabled !== true);
    const controlRow = toggle.closest(".control-row");
    controlRow.classList.toggle("control-row-locked", locked);
    if (locked) {
        controlRow.removeAttribute("title");
    } else {
        controlRow.title = "🔒";
    }
}

function getControlLockKey(location, control) {
    return JSON.stringify([location, control]);
}

function openControlPinModal(location, control, action) {
    pendingControlAction = { location, control, action };
    const controlName = control === "sending" ? "Email sending" : "Power";
    document.getElementById("control-pin-title").textContent =
        action === "lock" ? `Lock ${controlName}` : `Unlock ${controlName}`;
    document.getElementById("control-pin-description").textContent =
        action === "lock"
            ? `Enter the PIN to lock ${controlName.toLowerCase()} for ${location}.`
            : `Enter the PIN to unlock ${controlName.toLowerCase()} for ${location}.`;
    document.getElementById("control-pin-submit").textContent =
        action === "lock" ? "Lock control" : "Unlock control";
    document.getElementById("control-pin-input").value = "";
    document.getElementById("control-pin-error").classList.add("d-none");
    bootstrap.Modal.getOrCreateInstance(
        document.getElementById("controlPinModal")
    ).show();
}

async function submitControlPin(event) {
    event.preventDefault();
    if (!pendingControlAction) return;

    const pinInput = document.getElementById("control-pin-input");
    const pinError = document.getElementById("control-pin-error");
    if (!/^\d{4}$/.test(pinInput.value)) {
        pinError.textContent = "Enter a 4-digit PIN.";
        pinError.classList.remove("d-none");
        pinInput.focus();
        pinInput.select();
        return;
    }

    const { location, control, action } = pendingControlAction;
    const lockKey = getControlLockKey(location, control);
    try {
        const response = await fetch("/api/device-controls", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                location,
                control,
                action,
                pin: pinInput.value
            })
        });
        const result = await response.json();
        if (!response.ok) {
            throw new Error(result.message || "Unable to change control lock.");
        }

        if (action === "lock") {
            lockedControls.add(lockKey);
        } else {
            lockedControls.delete(lockKey);
        }

        const card = [...document.querySelectorAll("#temperature-container [data-location]")]
            .find(item => item.dataset.location === location);
        const record = temperatureData.find(item => item.location === location);
        if (record) {
            record[`${control}_locked`] = result.locked;
        }
        if (card && record) setControlDisplay(card, control, record[control]);

        pendingControlAction = null;
        bootstrap.Modal.getInstance(
            document.getElementById("controlPinModal")
        ).hide();
        showToast(
            `${control === "sending" ? "Email sending" : "Power"} ${action === "lock" ? "locked" : "unlocked"}.`
        );
    } catch (error) {
        pinError.textContent = error.message || "Unable to change control lock.";
        pinError.classList.remove("d-none");
        pinInput.focus();
        pinInput.select();
    }
}

async function updateDeviceControl(location, toggle) {
    const control = toggle.dataset.control;
    const desiredValue = toggle.checked;
    toggle.disabled = true;

    try {
        const response = await fetch("/api/device-controls", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                location,
                control,
                value: desiredValue
            })
        });
        const result = await response.json();

        if (!response.ok) {
            throw new Error(result.message || "Unable to save control setting.");
        }

        const indicator = toggle.closest(".control-row").querySelector(".control-indicator");
        indicator.textContent = control === "sending"
            ? `Email sending ${desiredValue ? "ON" : "OFF"}`
            : `Power ${desiredValue ? "ON" : "OFF"}`;
        indicator.classList.toggle("is-on", desiredValue);
        indicator.classList.toggle("is-off", !desiredValue);
        const record = temperatureData.find(item => item.location === location);
        if (record) record[control] = desiredValue;
    } catch (error) {
        toggle.checked = !desiredValue;
        showToast(error.message || "Unable to connect to server.");
    } finally {
        toggle.disabled = false;
    }
}

function updateSummary() {
    document.getElementById("total-lines").textContent = temperatureData.length;
    document.getElementById("normal-count").textContent = temperatureData.filter(
        location => location.status === "NORMAL"
    ).length;
    document.getElementById("alert-count").textContent = temperatureData.filter(
        location => ["WARNING", "CRITICAL"].includes(location.status)
    ).length;
}

function updateChartSelector() {
    const selector = document.getElementById("chart-line-select");
    selector.replaceChildren();

    const defaultOption = document.createElement("option");
    defaultOption.value = "";
    defaultOption.textContent = "Select Temperature Location";
    selector.appendChild(defaultOption);

    temperatureData.forEach(location => {
        const option = document.createElement("option");
        option.value = location.location;
        option.textContent = location.location;
        selector.appendChild(option);
    });

    selector.value = selectedLocation;
}

function selectLocation(location) {
    if (
        location &&
        !temperatureData.some(item => item.location === location)
    ) return;

    selectedLocation = location;
    document.getElementById("chart-line-select").value = location;

    document.querySelectorAll(".temperature-card").forEach(card => {
        card.classList.toggle(
            "temperature-card-selected",
            card.closest("[data-location]")?.dataset.location === location
        );
    });

    updateChart();
}

function createOrUpdateChart(chart, canvasId, labels, values, config) {
    if (!chart) {
        return new Chart(document.getElementById(canvasId), {
            type: "line",
            data: {
                labels,
                datasets: [{
                    label: config.label,
                    data: values,
                    borderColor: config.color,
                    backgroundColor: config.background,
                    borderWidth: 2.5,
                    fill: true,
                    tension: 0.4,
                    pointRadius: 2,
                    pointBackgroundColor: config.color
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            title(items) {
                                const item = historyData[selectedLocation]?.[items[0]?.dataIndex];
                                if (!item) return "";

                                return [
                                    item.date ? formatHistoryDate(item.date) : "",
                                    item.time || ""
                                ].filter(Boolean).join(" ");
                            }
                        }
                    }
                },
                scales: {
                    y: {
                        title: { display: true, text: config.axisTitle },
                        grid: { color: "#f0f2f6" }
                    },
                    x: { grid: { display: false } }
                }
            }
        });
    }

    chart.data.labels = labels;
    chart.data.datasets[0].data = values;
    chart.update();
    return chart;
}

function updateChart() {
    const history = historyData[selectedLocation] || [];
    const labels = history.map(item => item.time || "");
    const temperatures = history.map(item => item.temperature);
    const humidities = history.map(item => item.humidity);
    let readingLabel = selectedReadingCount === "all"
        ? "All readings in selected range"
        : `Latest ${selectedReadingCount} readings`;

    if (selectedDate && selectedHour) {
        const [year, month, day] = selectedDate.split("-").map(Number);
        const date = new Date(year, month - 1, day);
        const formattedDate = date.toLocaleDateString("en-PH", {
            year: "numeric",
            month: "short",
            day: "numeric"
        });
        readingLabel += ` - ${formattedDate}, ${selectedHour}:00-${selectedHour}:59`;
    }

    document.getElementById("temperature-reading-label").textContent = readingLabel;
    document.getElementById("humidity-reading-label").textContent = readingLabel;

    temperatureChart = createOrUpdateChart(
        temperatureChart,
        "temperatureChart",
        labels,
        temperatures,
        {
            label: "Temperature",
            color: "#2563eb",
            background: "rgba(37, 99, 235, 0.10)",
            axisTitle: "Temperature (°C)"
        }
    );
    humidityChart = createOrUpdateChart(
        humidityChart,
        "humidityChart",
        labels,
        humidities,
        {
            label: "Humidity",
            color: "#0891b2",
            background: "rgba(8, 145, 178, 0.10)",
            axisTitle: "Humidity (%)"
        }
    );
}

function getLocalDateString() {
    const now = new Date();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${now.getFullYear()}-${month}-${day}`;
}

async function loadTemperatures() {
    try {
        const readingCount = historyMode === "readings"
            ? selectedReadingCount
            : 100;
        const response = await fetch(
            `/api/temperatures?readings=${readingCount}&_=${Date.now()}`,
            { cache: "no-store" }
        );
        const result = await response.json();

        if (!response.ok) {
            throw new Error(result.message || "Unable to load temperature data.");
        }

        temperatureData = result.locations || [];
        renderTemperatureCards();
        updateSummary();
        updateChartSelector();
        if (historyMode === "readings") {
            historyData = {};
            temperatureData.forEach(location => {
                historyData[location.location] = location.history || [];
            });
        }
        updateChart();
        loadErrorShown = false;
    } catch (error) {
        console.error(error);
        if (!loadErrorShown) {
            showToast(error.message || "Unable to connect to Supabase.");
            loadErrorShown = true;
        }
    }
}

async function loadHistoryRanges() {
    const dateInput = document.getElementById("history-date-select");
    const rangeSelector = document.getElementById("time-range-select");
    const readingSelector = document.getElementById("reading-count-select");
    const allOption = readingSelector.querySelector('option[value="all"]');
    const date = dateInput.value;
    selectedDate = date;
    selectedHour = "";
    rangeSelector.disabled = true;
    rangeSelector.replaceChildren();
    historyData = {};

    if (!date) {
        historyMode = "readings";
        if (selectedReadingCount === "all") {
            selectedReadingCount = 100;
            readingSelector.value = "100";
        }
        allOption.disabled = true;
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "Select a date first";
        rangeSelector.appendChild(option);
        updateChart();
        await loadTemperatures();
        return;
    }

    historyMode = "range";
    selectedReadingCount = "all";
    readingSelector.value = "all";
    allOption.disabled = true;
    updateChart();

    try {
        const response = await fetch(
            `/api/history-ranges?date=${encodeURIComponent(date)}`
        );
        const result = await response.json();
        if (!response.ok) {
            throw new Error(result.message || "Unable to load time ranges.");
        }
        if (date !== dateInput.value) return;

        const ranges = result.ranges || [];
        if (ranges.length === 0) {
            const option = document.createElement("option");
            option.value = "";
            option.textContent = "No time ranges";
            rangeSelector.appendChild(option);
            return;
        }

        ranges.forEach(range => {
            const option = document.createElement("option");
            option.value = range.value;
            option.textContent = range.label;
            rangeSelector.appendChild(option);
        });

        selectedHour = ranges[0].value;
        rangeSelector.value = selectedHour;
        allOption.disabled = false;
        historyErrorShown = false;
        await loadHistory();
    } catch (error) {
        console.error(error);
        if (!historyErrorShown) {
            showToast(error.message || "Unable to load time ranges.");
            historyErrorShown = true;
        }
    } finally {
        if (date === dateInput.value) {
            rangeSelector.disabled = rangeSelector.options.length === 0 ||
                rangeSelector.options[0].value === "";
        }
    }
}

async function loadHistory() {
    if (!selectedDate || !selectedHour) {
        historyData = {};
        updateChart();
        return;
    }

    const date = selectedDate;
    const hour = selectedHour;
    const readingCount = selectedReadingCount;
    const params = new URLSearchParams({
        date,
        hour,
        readings: String(readingCount)
    });

    try {
        const response = await fetch(`/api/history?${params.toString()}`);
        const result = await response.json();
        if (!response.ok) {
            throw new Error(result.message || "Unable to load selected history.");
        }
        if (
            date !== selectedDate ||
            hour !== selectedHour ||
            readingCount !== selectedReadingCount
        ) {
            return;
        }

        historyData = result.history || {};
        updateChart();
        historyErrorShown = false;
    } catch (error) {
        console.error(error);
        if (!historyErrorShown) {
            showToast(error.message || "Unable to load selected history.");
            historyErrorShown = true;
        }
    }
}

document.getElementById("chart-line-select").addEventListener("change", event => {
    selectLocation(event.target.value);
});

document.getElementById("reading-count-select").addEventListener("change", event => {
    if (event.target.value === "all") {
        if (selectedDate && selectedHour) {
            historyMode = "range";
            selectedReadingCount = "all";
            loadHistory();
        }
        return;
    }

    historyMode = "readings";
    selectedReadingCount = Number(event.target.value);
    selectedDate = "";
    selectedHour = "";
    document.getElementById("history-date-select").value = "";
    const rangeSelector = document.getElementById("time-range-select");
    rangeSelector.disabled = true;
    rangeSelector.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Select a date first";
    rangeSelector.appendChild(placeholder);
    document.querySelector('#reading-count-select option[value="all"]').disabled = true;
    loadTemperatures();
});

document.getElementById("history-date-select").addEventListener("change", () => {
    loadHistoryRanges();
});

document.getElementById("time-range-select").addEventListener("change", event => {
    selectedHour = event.target.value;
    historyMode = "range";
    document.getElementById("reading-count-select").value = "all";
    selectedReadingCount = "all";
    document.querySelector('#reading-count-select option[value="all"]').disabled = false;
    loadHistory();
});

const controlPinModalElement = document.getElementById("controlPinModal");
controlPinModalElement.addEventListener("shown.bs.modal", () => {
    document.getElementById("control-pin-input").focus();
});
controlPinModalElement.addEventListener("hidden.bs.modal", () => {
    pendingControlAction = null;
});
document.getElementById("control-pin-form").addEventListener(
    "submit",
    submitControlPin
);

updateDate();
document.getElementById("history-date-select").value = "";
selectedDate = "";
loadTemperatures();
setInterval(loadTemperatures, 5000);
setInterval(() => {
    const now = new Date();
    const currentHour = String(now.getHours()).padStart(2, "0");
    if (
        historyMode === "range" &&
        selectedDate === getLocalDateString() &&
        selectedHour === currentHour
    ) {
        loadHistory();
    }
}, 30000);
