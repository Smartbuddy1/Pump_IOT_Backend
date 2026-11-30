async function testApi() {
    try {
        console.log("Logging in as Super Admin...");
        const loginRes = await fetch('http://localhost:5000/api/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                username: process.env.TEST_USERNAME,
                password: process.env.TEST_PASSWORD
            })
        });
        const loginData = await loginRes.json();
        console.log("Login status:", loginRes.status);
        const token = loginData?.data?.token;
        if (!token) return;
        console.log("Got token.");
        
        console.log("Creating OMC...");
        const omcRes = await fetch('http://localhost:5000/api/v1/omc', {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                name: 'hp3',
                location: 'niphad',
                contact: '8796654568',
                contact_password: process.env.TEST_CONTACT_PASSWORD
            })
        });
        const omcData = await omcRes.json();
        console.log("Response Status:", omcRes.status);
        console.log("Created:", omcData.success);
    } catch (e) {
        console.error("Error:", e);
    }
}
testApi();
