const fs = require('fs');
const puppeteer = require('puppeteer');
const crypto = require('crypto');

const CONFIG_FILE = 'config.json';
const STATE_FILE = 'state.json';

/**
 * Loads configuration from the JSON file.
 */
function loadConfig() {
    if (!fs.existsSync(CONFIG_FILE)) {
        console.error(`Config file ${CONFIG_FILE} not found!`);
        process.exit(1);
    }
    try {
        return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch (err) {
        console.error(`Error parsing ${CONFIG_FILE}:`, err);
        process.exit(1);
    }
}

/**
 * Loads the previous state (hashes) from the state file.
 */
function loadState() {
    if (!fs.existsSync(STATE_FILE)) {
        return {};
    }
    try {
        return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch (e) {
        console.error("Error reading state file, starting fresh.");
        return {};
    }
}

/**
 * Saves the current state (hashes) to the state file.
 */
function saveState(state) {
    try {
        fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    } catch (err) {
        console.error("Error saving state:", err);
    }
}

/**
 * Calculates MD5 hash of the content string.
 */
function calculateHash(content) {
    return crypto.createHash('md5').update(content).digest('hex');
}

/**
 * Scrapes a single company website.
 * @param {object} browser - Puppeteer browser instance
 * @param {object} company - Company object {name, url}
 * @param {string} previousHash - The hash from the last run
 * @returns {object} Result object
 */
async function scrapeCompany(browser, company, previousHash) {
    const page = await browser.newPage();
    try {
        // Block unnecessary resources to speed up scraping
        await page.setRequestInterception(true);
        page.on('request', (req) => {
            const resourceType = req.resourceType();
            if (['image', 'stylesheet', 'font', 'media'].includes(resourceType)) {
                req.abort();
            } else {
                req.continue();
            }
        });

        // Navigate and wait for network to be idle
        await page.goto(company.url, { waitUntil: 'networkidle0', timeout: 60000 });
        
        // Extract content (using body innerText for simplicity)
        const content = await page.evaluate(() => document.body.innerText);
        const currentHash = calculateHash(content);
        
        let result = {
            name: company.name,
            url: company.url,
            changed: false,
            hash: currentHash,
            error: null
        };

        if (previousHash && previousHash !== currentHash) {
            result.changed = true;
        }

        return result;

    } catch (err) {
        return {
            name: company.name,
            url: company.url,
            changed: false,
            hash: previousHash, // Keep old hash to avoid false positives on next run if error
            error: err.message
        };
    } finally {
        // Ensure page is closed to free memory
        await page.close().catch(() => {});
    }
}

/**
 * Runs a batch of scraping jobs with concurrency limit.
 */
async function runBatch(companies, workers, headless) {
    console.log(`\n--- Starting scrape job for ${companies.length} companies ---`);
    const browser = await puppeteer.launch({ 
        headless: headless,
        args: ['--no-sandbox', '--disable-setuid-sandbox'] // Useful for some environments
    });
    
    const state = loadState();
    let processedCount = 0;
    let index = 0;
    
    // Worker function that picks tasks from the queue
    const workerTask = async (workerId) => {
        while (index < companies.length) {
            const i = index++; // Atomic increment
            if (i >= companies.length) break;
            
            const company = companies[i];
            const previousHash = state[company.name];
            
            console.log(`[Worker ${workerId}] Checking ${company.name}...`);
            
            const result = await scrapeCompany(browser, company, previousHash);
            
            if (result.error) {
                console.error(`[Worker ${workerId}] Error checking ${company.name}: ${result.error}`);
            } else {
                if (result.changed) {
                    console.log(`\n>>> [NEW JOB POSTED] detected at ${company.name} (${company.url})! <<<\n`);
                    state[company.name] = result.hash;
                } else if (!previousHash) {
                    console.log(`[Worker ${workerId}] Initial scan for ${company.name} completed.`);
                    state[company.name] = result.hash;
                }
                // Update state immediately in memory object
            }
            processedCount++;
        }
    };

    // Spawn workers
    const workerPromises = [];
    const numWorkers = Math.min(workers, companies.length); // Don't create more workers than tasks
    
    for (let i = 0; i < numWorkers; i++) {
        workerPromises.push(workerTask(i + 1));
    }
    
    await Promise.all(workerPromises);
    
    saveState(state);
    await browser.close();
    console.log(`--- Scrape job completed. Processed ${processedCount}/${companies.length} ---`);
}

/**
 * Main execution loop.
 */
async function main() {
    console.log("Career Webscraper Service Started");
    
    while (true) {
        try {
            // Reload config each iteration to allow updates without restarting
            const config = loadConfig();
            
            await runBatch(config.companies, config.workers, config.headless);
            
            console.log(`Waiting ${config.interval / 1000} seconds until next run...`);
            await new Promise(resolve => setTimeout(resolve, config.interval));
            
        } catch (err) {
            console.error("Critical error in main loop:", err);
            // Wait a bit before retrying to avoid tight loop on error
            await new Promise(resolve => setTimeout(resolve, 10000)); 
        }
    }
}

if (require.main === module) {
    main();
}

module.exports = { loadConfig, loadState, saveState, calculateHash, scrapeCompany, runBatch };

